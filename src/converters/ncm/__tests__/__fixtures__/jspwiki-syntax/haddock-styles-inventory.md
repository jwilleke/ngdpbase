# Apache JSPWiki Haddock template -- dynamic & CSS style inventory

Derived from code in the `apache/jspwiki` master sources (verified identical to upstream master on 2026-09-12). Where the live wiki pages (https://jspwiki-wiki.apache.org, pages "Haddock Template", "Haddock Styles", "Haddock Styles Test page", and style sub-pages) disagree, the code wins and the disagreement is noted.

## Sources and abbreviations

- `WB` = `jspwiki-war/src/main/scripts/wiki/Wiki.Behaviors.js` -- THE registry; every `wiki.add(selector, fn)` / `wiki.once(selector, fn)` is a dynamic style
- `beh/` = `jspwiki-war/src/main/scripts/behaviors/` (Accordion, AddCSS, Collapsible, Columns, CommentBox, Element.Reflect, Flip, GraphBar, Magnify, TableX*, Tabs, Viewer*)
- `less/` = `jspwiki-war/src/main/styles/haddock/default/` (imported by `less/build.less`)
- `bs/` = `jspwiki-war/src/main/styles/haddock/bootstrap/` (Bootstrap 3.3.x, imported unchanged by `less/build.less:36-86`)
- `fontjspwiki/` = `jspwiki-war/src/main/styles/haddock/fontjspwiki/`
- Helpers: `jspwiki-war/src/main/scripts/moo-extend/String.Extend.js` (`sliceArgs` 228-237, `fetchContext` 251-259, `deCamelize` 64-68)
- Parser: `jspwiki-main/src/main/java/org/apache/wiki/parser/JSPWikiMarkupParser.java` (`handleDiv` 1441-1525)
- Bundle: `jspwiki-war/src/main/config/wro/wro-haddock.xml` loads every behavior above plus `less/build.less`
- The live "Haddock Template" page lists only 6 dynamic styles (add-css, table-filter, sortable, viewer, slimbox, carousel) and defers to "Haddock Styles"; the full doc list lives on "Haddock Styles".

## Mechanics every renderer must reproduce

- `%%a.b.c` -> `class="a b c"` (`.` becomes space; chars outside `[\s-_\w]` stripped) (JSPWikiMarkupParser.java:1465-1466). `%%(css)` -> `style`; `%%cls(css)` both.
- span vs div (JSPWikiMarkupParser.java:1511-1521): if anything follows the class on the SAME line -> `<span>`; if the line ends after the class -> `<div>` (block). Many behaviors select `div[...]` (collapse, collapsebox, commentbox, columns, zebra, table-*, flip/flop, dropcaps, prettify), so they need the block form.
- Close with `/%` or a bare `%%` followed by a non-letter (JSPWikiMarkupParser.java:1477-1492).
- Selector semantics in WB: `[class^=x]` -> `x...` must be the FIRST class (`%%columns.border` works, `%%border.columns` does not); `[class|=x]` -> class attribute exactly `x` or starting `x-` (`%%scrollable-150` yes, `%%scrollable.small` no); `.x` -> any position; all case-sensitive.
- Arguments: `name-a-b-c` -> `sliceArgs` returns `[a,b,c]` using `\w` only, so hex colours are written without `#`. Context: `fetchContext` picks the first of `default|primary|success|info|warning|danger` in the class string (default `default`) and returns `<base> <base>-<ctx>`.
- Page-wide: `[{SET page-styles='a b'}]` adds classes to `div.page-content` (`jspwiki-war/src/main/webapp/templates/default/PageContent.jsp:33`). Works for selectors not anchored with `^=` on that div (e.g. `prettify`, `prettify-nonum`, `table-condensed-fit`, `wiki-slides`), not for `[class^=...]` styles (first class is `page-content`).
- Heading levels: `!` = h4, `!!` = h3, `!!!` = h2. Tabs/accordions accept h1-h4 as pane separators.
- Collapse/collapsebox only run inside `.page` or `.sidebar` (WB:405-407).

## Count

- 67 inventory entries: 44 JS-behavior styles (WB registry order), 21 CSS-only style groups, 2 non-style/control entries (xflow, inline css)
- 361 test inputs in the corpus

## Inventory

### 1. %%progress (progress-bar shortcut for graphBars)

- Kind: JS + CSS
- Markup / variants: `%%progress <v> /%`, `%%progress <v>/<max> /%`, and any `-`-args accepted by graphBars appended to the name: `-inside`, `-striped`, `-active`, `-success|info|warning|danger`, a colour name or hex (`-red`, `-Gold`, `-ff1eb2`). (`-after`, shown in the source comment, is parsed as a colour and silently ignored.)
- Example: `%%progress 50 /%`
- More examples (test ids): `progress-value-max`, `progress-inside`, `progress-red-striped`, `progress-danger-inside-active`, `progress-success-inside`, `progress-Gold-inside`, `progress-hexcolor-inside`
- What it does: Selector `*[class^=progress]` (WB:103-118). Reads the element text; if it matches `N/M` the max becomes M (default 100). Wraps the element in `<tag class="graphBars-<original-class>-minv0-maxv<M>">` and renames the element to `gBar`, so the graphBars behavior (entry graphBars) then renders a 2-segment Bootstrap progress bar (`progress` is a graphBars arg meaning isProgress, GraphBar.js:168). CSS: `.gb-group`/`.gb-bar` in less/GraphBar.less:70-92 reuse Bootstrap `.progress`/`.progress-bar` (bs/progress-bars.less:26-87).
- Child structure: Inline content must be only a number or `N/M`. Usually written inline (span).
- Notes: Source comment WB:93-101 lists `%%progress-after 50 /%`; code has no `after` handling (GraphBar.js:152-197).

### 2. %%pie (static CSS pie chart) -- JS only, no CSS shipped

- Kind: JS (CSS missing)
- Markup / variants: `%%pie <n>% /%`, `%%pie-<color1>-<color2> ..`, `%%pie-<c1>-<c2>-r<radius> ..` (variants only in the source comment).
- Example: `%%pie 20% /%`
- More examples (test ids): `pie-red-blue`, `pie-red-blue-r50`
- What it does: Selector `.pie` (WB:130-135): sets `style.animationDelay = -<n>s` and `data-percent="<n>%"`. The Lea Verou pie technique needs `Pie.less`, but it is commented out in less/build.less:152, so stock Haddock renders plain text.
- Child structure: Inline number (optionally with %).
- Notes: Colour/radius variants are not parsed by any code; they would only matter with the missing Pie.less.

### 3. %%pie2 (experimental SVG pie)

- Kind: JS (no CSS shipped)
- Markup / variants: `%%pie2 <n> /%`
- Example: `%%pie2 35 /%`
- What it does: Selector `.pie2` (WB:913-933): replaces text with an inline `<svg viewBox="0 0 32 32"><title>n</title><circle r=16 cx=16 cy=16 stroke-dasharray="n 100"/></svg>`. No LESS styles it (Pie.less not built).
- Child structure: Inline number.
- Notes: Marked 'Experimental' in the source.

### 4. %%graphBars + %%gBar (graph bars)

- Kind: JS + CSS
- Markup / variants: Container `%%graphBars[<BarName>][-arg...]`; bar values `%%gBar[<BarName>] <number> /%`. Args (case-insensitive, GraphBar.js:162-189): `vertical`, `gauge` (colour gradient by value), `progress` (2 bars summing to 100%), `inside` (value text inside the bar), `striped`, `active` (animated stripes, implies striped), `success|info|warning|danger` (Bootstrap bar colour), `minv<N>`/`maxv<N>` (value range), `min<N>`/`max<N>` (bar pixel length range; defaults offset 40px, size 400px), any other token parsed as a colour name/hex -> first = color1, second = color2 (blend across bars, or progress remainder colour).
- Example: `%%graphBars\n%%gBar 25 /%\n%%gBar 50 /%\n%%gBar 100 /%\n/%`
- More examples (test ids): `graphBars-inline-max150`, `graphBars-success`, `graphBars-info`, `graphBars-warning`, `graphBars-danger`, `graphBars-striped`, `graphBars-active`, `graphBars-two-colors-blend`, `graphBars-gauge`, `graphBars-progress`, `graphBars-vertical-inside`, `graphBars-minv-maxv`, `graphBars-named-table-column`, `graphBars-named-gbar`
- What it does: Selector `*[class^=graphBars]` (WB:140) -> `GraphBar` class (beh/GraphBar.js:87-271). Collects `.gBar<BarName>` elements; if none, and the container holds a table, takes the table column (header cell text == BarName) or row (first cell == BarName) via TableX.filter (beh/TableX.js:90-125). Values are converted to numbers/dates (`toNatural`) and scaled to 0..1 (`data.scale(minv,maxv)`), then each value gets a `span.gb-group > span.gb-bar` injected before it (or at top of a td) (GraphBar.js:216-269). CSS: less/GraphBar.less:70-92.
- Child structure: Needs child `%%gBar` spans, or a wiki table whose column header / row header equals the BarName suffix (e.g. `%%graphBarsWeight` + a `|| Weight` column). BarName is case-sensitive and not lower-cased.
- Notes: GraphBar.js header comment says the value class is `gbBar`; the code option is `gBar` (GraphBar.js:93). Haddock Styles page lists `%%graphbar` and the editor cssDlg inserts `graphBar` (Wiki.Snips.JSPWiki.js cssDlg) -- neither matches the case-sensitive `[class^=graphBars]` selector; code wins: `graphBars`.

### 5. %%tabbedSection / %%tabs (+ %%tab-&lt;Name&gt; panes)

- Kind: JS + CSS
- Markup / variants: `%%tabbedSection`, `%%tabs` (identical behavior); child panes either `%%tab-<CamelCaseName>` blocks or headings `!`/`!!`/`!!!` (h4/h3/h2; h1 also accepted).
- Example: `%%tabbedSection\n%%tab-FirstTab\nFirst tab content.\n/%\n%%tab-SecondTab\nSecond tab content.\n/%\n/%`
- More examples (test ids): `tabbedSection-headings`, `tabs-headings`, `tabs-panes`, `tabs-h3-headings`, `tabs-preselect-active-pane`
- What it does: Selector `.tabbedSection,.tabs` -> `Tab` (WB:149; beh/Tabs.js:78-193). getPanes (Tabs.js:165-191): if the first child is not `[class^=tab-]` and is h1-h4, removes `.hashlink/.editsection/.labels` from those headings and groups each heading + following siblings into `div.tab-<Heading-Text-camelCased>` with `data-pane` = heading HTML and `id` = heading id. Builds `ul.nav.nav-tabs > li > a` before the container, adds `tab-content` to the container and `tab-pane` to panes; first pane (or one with class `active`) is active; tab clicks set the URL hash, `popstate` re-activates. Pane caption = `data-pane` or `className.slice(4).deCamelize()` (`tab-FirstTab` -> `First Tab`). CSS: less/Tabs.less:42-59 + Bootstrap navs (bs/navs.less:76).
- Child structure: REQUIRED: children must be all `%%tab-...` divs or all headings of the same level as the first heading (the first child's tag decides). Cannot mix the two markups (Tabbed Sections page). Block form (newline after the class).
- Notes: Haddock Styles page lists a bare `%%tab` style; there is no `.tab` selector -- `tab-<Name>` only has meaning as a pane inside tabs/pills/accordions.

### 6. %%pills

- Kind: JS + CSS
- Markup / variants: `%%pills` with `%%tab-<Name>` panes or headings.
- Example: `%%pills\n!First Tab\nFirst tab content.\n!Second Tab\nSecond tab content.\n/%`
- More examples (test ids): `pills-panes`
- What it does: Selector `.pills` -> `Tab` with option `nav: "ul.nav.nav-pills"` (WB:150). Same DOM transform as tabs, Bootstrap pill navigation (bs/navs.less:117).
- Child structure: Same as tabbedSection (panes or same-level headings).

### 7. %%accordion (vertical collapsible panels)

- Kind: JS + CSS
- Markup / variants: `%%accordion`, `%%accordion-<context>` (default|primary|success|info|warning|danger -> panel colour), `%%accordion-close` / `%%accordion-closed` (all panels start closed); combinable e.g. `%%accordion-success-close`.
- Example: `%%accordion\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%`
- More examples (test ids): `accordion-panes`, `accordion-closed`, `accordion-danger`, `accordion-success-close`
- What it does: Selector `[class^=accordion]` -> `Accordion` (extends Tab) with no nav (WB:164; beh/Accordion.js:81-167). Panes from getPanes (headings or `%%tab-` blocks). Each pane is wrapped `div.panel.panel-<ctx> > div.panel-heading(toggle) + div > div.panel-body`, `panel-group` added to container, animated by MooTools `Fx.Accordion`; `alwaysHide` true (all may be closed); `closed` = `/-close/` in className (Accordion.js:113); context via `"panel".fetchContext` (Accordion.js:100; String.Extend.js:251-259). CSS: less/Accordion.less:73-86, Bootstrap panels (bs/panels.less).
- Child structure: REQUIRED child headings (same level) or `%%tab-<Name>` blocks.

### 8. %%leftAccordion / %%left-accordion

- Kind: JS + CSS
- Markup / variants: `%%leftAccordion`, `%%left-accordion`, optional context arg e.g. `%%leftAccordion-info`.
- Example: `%%leftAccordion\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%`
- More examples (test ids): `left-accordion`, `leftAccordion-info`
- What it does: Selector `[class^=leftAccordion],[class^=left-accordion]` -> Accordion `{type:"pills", position:"pull-left"}` (WB:165): `ul.nav.nav-pills.nav-stacked.pull-left` toggles to the left, each pane gets `panel panel-<ctx>` (Accordion.js:107-126). One pane always open. CSS less/Accordion.less:78-84.
- Child structure: Child headings or `%%tab-` blocks.

### 9. %%rightAccordion / %%right-accordion

- Kind: JS + CSS
- Markup / variants: `%%rightAccordion`, `%%right-accordion` (+ context arg).
- Example: `%%rightAccordion\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%`
- More examples (test ids): `right-accordion`
- What it does: Selector `[class^=rightAccordion],[class^=right-accordion]` -> Accordion `{type:"pills", position:"pull-right"}` (WB:166). Stacked pills on the right.
- Child structure: Child headings or `%%tab-` blocks.

### 10. %%tabbedAccordion / %%tabbed-accordion

- Kind: JS + CSS
- Markup / variants: `%%tabbedAccordion`, `%%tabbed-accordion`.
- Example: `%%tabbedAccordion\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%`
- More examples (test ids): `tabbed-accordion`
- What it does: Selector `.tabbedAccordion,.tabbed-accordion` -> Accordion `{type:"tabs"}` (WB:167): `ul.nav.nav-tabs` toggles on top, panes slide via Fx.Accordion, one always open.
- Child structure: Child headings or `%%tab-` blocks.

### 11. %%pillsAccordion / %%pills-accordion

- Kind: JS + CSS
- Markup / variants: `%%pillsAccordion`, `%%pills-accordion`.
- Example: `%%pillsAccordion\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%`
- More examples (test ids): `pills-accordion`
- What it does: Selector `.pillsAccordion,.pills-accordion` -> Accordion `{type:"pills"}` (WB:168): horizontal `ul.nav.nav-pills` on top, panes get `panel panel-<ctx>`. CSS less/Accordion.less:86.
- Child structure: Child headings or `%%tab-` blocks.

### 12. %%category (category popup links)

- Kind: JS + CSS
- Markup / variants: `%%category [PageLink] /%` (one or more wiki links inside).
- Example: `%%category [Main] /%`
- More examples (test ids): `category-multi`
- What it does: Selector `.category a.wikipage` (WB:174-178) -> `Wiki.Category` (scripts/wiki/Category.js): wraps each existing-page link in `span > (a.category-link + div.popup.hide)`; on click an AJAX request (`XHRCategories`) fills the popup with the pages that reference the category page. CSS less/Category.less:49-129 (`.category-link`, `.popup`, `.category:hover .popup.active`).
- Child structure: Needs `a.wikipage` children, i.e. links to EXISTING pages (non-existent pages render `a.createpage`, not matched).

### 13. %%alert (dismissable Bootstrap alert)

- Kind: JS + CSS
- Markup / variants: `%%alert`, combined with Bootstrap context classes `%%alert.alert-success|alert-info|alert-warning|alert-danger`.
- Example: `%%alert\nALERT\\\\\nThis is just some sample content.\n/%`
- More examples (test ids): `alert-danger`, `alert-success`, `alert-info`, `alert-warning`, `alert-warning-css-only`
- What it does: Selector `.alert` (WB:184-197): adds `alert-dismissable` and prepends `button.close` (x) that removes the element on click. CSS bs/alerts.less:9-73 (`.alert`, `.alert-dismissable`, `.alert-<ctx>`), bs/close.less:6.
- Child structure: Block or inline.
- Notes: `%%alert-danger` alone gets only the CSS colours: the `.alert` behavior (and base padding) needs the `alert` class too.

### 14. %%quote

- Kind: JS + CSS
- Markup / variants: `%%quote`
- Example: `%%quote\nThis is just some sample quote content.\n%%small Someone famous in Source Title /%\n/%`
- More examples (test ids): `quote-inline`
- What it does: Selector `.quote` (WB:203-207): wraps the element in `<blockquote>` to reuse Bootstrap blockquote styling; CSS less/type.less:682-686 (left border).
- Child structure: Block; a trailing `%%small source /%` is the Bootstrap citation idiom (Haddock Styles Test page).

### 15. %%caps (small caps)

- Kind: JS + CSS
- Markup / variants: `%%caps`
- Example: `%%caps SOME Mixed CASE Text /%`
- What it does: Selector `.caps` (WB:210-214): lower-cases all text nodes (`mapTextNodes`), and CSS `.text-smallcaps, .caps { font-variant: small-caps; letter-spacing:.1em }` (less/type.less:648-651) renders them as small caps.
- Child structure: Any.
- Notes: Not documented on the Haddock Styles page.

### 16. %%viewer (embedded media viewer)

- Kind: JS + CSS
- Markup / variants: Block `%%viewer [link] /%`, or link attribute `[text|url|class='viewer']`.
- Example: `%%viewer\n[Man Eater on VIMEO|https://vimeo.com/44866791]\n/%`
- More examples (test ids): `viewer-youtube`, `viewer-image`, `viewer-external-site`, `viewer-inline-span`, `viewer-link-class`
- What it does: Selector `a.viewer, div.viewer a, span.viewer a` (WB:222-232): `Viewer.preload(href, {width:800,height:600})` resolves the URL against `Viewer.LIB` (beh/Viewer.js:159-335): images (.bmp/.gif/.png/.jpg/.jpeg/.tiff) -> `<img>`; .pdf/.doc(x)/.xls(x)/.ppt(x)/.zip/.rar -> Google Docs viewer iframe; Google Maps, Facebook, Flickr, YouTube, DailyMotion, MetaCafe, MySpace, Veoh, TED, Viddler, Vimeo, JSFiddle, CodePen -> embed/iframe; any other http(s) URL (incl. wiki pages) -> iframe. The link (and a following `img.outlink`) is replaced by the viewport element with class `viewport` (CSS less/Viewer.less:41-61).
- Child structure: Needs one or more links inside (or the class on the link itself).

### 17. %%maps / %%map (Google Maps viewer from an address)

- Kind: JS
- Markup / variants: `%%maps <address> /%`, `%%map <address> /%`
- Example: `%%maps Atomium, Brussels, Belgium /%`
- More examples (test ids): `map`
- What it does: Selector `.maps,.map` (WB:235-246): builds `https://maps.google.com/maps?q=<encoded text>` and replaces the element with a Viewer iframe (`&output=embed`, Viewer.js:176-187), class `viewport`.
- Child structure: Plain-text address as content.
- Notes: No specific LESS beyond `.viewport`.

### 18. class='slimbox-link' (whole link opens Slimbox)

- Kind: JS + CSS
- Markup / variants: Link attribute only: `[text|url|class='slimbox-link']` (also works as `%%slimbox-link` around nothing -- selector is `a.slimbox-link`).
- Example: `[Bootstrap|http://getbootstrap.com/|class='slimbox-link']`
- What it does: Selector `a.slimbox-link` (WB:332-336): `TheSlimbox.watch(element)` -- clicking the link opens the modal Slimbox viewer (beh/Viewer.Slimbox.js:133). CSS less/Viewer.Slimbox.less, less/Template.Nav.less (`.slimbox-link`).
- Child structure: Must be on an `<a>`.

### 19. %%slimbox / %%lightbox / %%slimbox-attachments (modal media viewer)

- Kind: JS + CSS
- Markup / variants: `%%slimbox`, `%%lightbox` (alias), `%%slimbox-attachments` (only attachment links), link form `[text|url|class='slimbox']`.
- Example: `%%slimbox\n* [Poppy|https://example.com/img/poppy.jpg]\n* [Man Eater|https://vimeo.com/44866791]\n* [Main]\n/%`
- More examples (test ids): `slimbox-table`, `lightbox`, `slimbox-attachments`, `slimbox-link-class`
- What it does: Selector `.slimbox-attachments,*[class~=slimbox],*[class~=lightbox]` (WB:338-362). Collects links via filterJSPWikiLinks (WB:300-316): images (not paperclip/outlink icons), `a.attachment`, `a.external`, `a.wikipage`, `a.interwiki`, RecentChanges links (or only `a.attachment` for slimbox-attachments). Inserts a `button.slimbox-btn` after each; inline `<img>` are converted to `a.attachment` links. Multiple links -> next/prev navigation. Singleton viewer created on `body` (WB:318-328). CSS less/Viewer.Slimbox.less.
- Child structure: Links/images inside the block (or the class on a single link).

### 20. %%carousel (auto-rotating viewer)

- Kind: JS + CSS
- Markup / variants: `%%carousel`. (`%%carousel-auto` appears in the source comment WB:367 but is not implemented -- see notes.)
- Example: `%%carousel\n[https://example.com/img/poppy.jpg]\n[https://example.com/img/tomato.png]\n[Man Eater|https://vimeo.com/44866791]\n/%`
- More examples (test ids): `carousel-auto-doc-only`
- What it does: Selector `.carousel` (WB:369-376) -> `Viewer.Carousel` (beh/Viewer.Carousel.js:67-): preloads all links (same filter as slimbox) via Viewer, then REPLACES the container content with `div.carousel-progress`, `ol.carousel-indicators > li`, `div.carousel-inner > div.item(.active) > <media> + div.carousel-caption`, `a.controls.prev/next`. Options `cycle: 1e4` (10 s), width 400, height 300 (Viewer.Carousel.js:72-76); cycling pauses on mouseenter and runs after mouseleave. Resets className to `carousel` (line 121). CSS less/Viewer.Carousel.less:42-75 + bs/carousel.less.
- Child structure: Links/images inside.
- Notes: `%%carousel-auto` does not match the `.carousel` selector (class would be `carousel-auto`) and no code parses `auto`; auto-rotation is always on (after first hover).

### 21. %%collapse (collapsible lists)

- Kind: JS + CSS
- Markup / variants: `%%collapse`, combinable with list styles: `%%collapse.list-nostyle`, `%%collapse.list-unstyled`, `%%collapse.list-group`, `%%collapse.tree`.
- Example: `%%collapse\n* List item 1\n* List item 2\n** List item 21\n** List item 22\n* List item 3\n/%`
- More examples (test ids): `collapse-ol-initially-closed`, `collapse-mixed`, `collapse-list-group`, `collapse-list-nostyle`, `collapse-tree`
- What it does: Selector `.page div[class^=collapse]` / `.sidebar div[class^=collapse]` (WB:405-407) -> `Collapsible` (beh/Collapsible.js:277-300). For `.collapse`, every `li` with a nested `ul`/`ol` gets the nested list marked `collapse-body`; nested `ol` => initially closed (Collapsible.js:70-80). A `button.collapse-btn` (triangle) is inserted in every li (disabled if no sublist), with aria-expanded, keyboard (space/enter) toggle and animated height. State persisted in cookie `JSPWiki.Collapse.<PageName>` (or `...Sidebar`) (WB:393-403). CSS less/Collapsible.less:34-138.
- Child structure: REQUIRED nested wiki lists (`*`/`**` or `#`/`##`). Block `div` required (newline after class) and must sit inside `.page` or `.sidebar`.
- Notes: Bullets inside the collapse list are hidden (`list-style:none`) and replaced by the buttons.

### 22. %%collapsebox (collapsible box)

- Kind: JS + CSS
- Markup / variants: `%%collapsebox`, `%%collapsebox-closed` or `%%collapsebox.closed` (initially closed), contextual colour via extra classes `%%collapsebox.default|success|info|warning|danger` (CSS contextual boxes), combinable `%%collapsebox-closed.info`.
- Example: `%%collapsebox\n! Title of the box\nHere is the body of the box.\n/%`
- More examples (test ids): `collapsebox-closed`, `collapsebox-dot-closed`, `collapsebox-info`, `collapsebox-default`, `collapsebox-success`, `collapsebox-warning`, `collapsebox-danger`, `collapsebox-nested`
- What it does: Same registration as collapse (WB:405-407); non-`.collapse` elements go to buildCollapsibleBox (Collapsible.js:101-120): the FIRST element child is the header; all following siblings move into `div.collapse-body` (skipped if body text empty); `-closed` in className adds `closed` (line 116); `closed` class => collapsed. `button.collapse-btn` (+/- icon) inserted first. Cookie-persisted state. CSS less/Collapsible.less:165-210, less/CommentBox.less:51.
- Child structure: REQUIRED: first child should be a heading (`!`, `!!`, `!!!`) -> clickable title; rest is body. Block form, inside `.page`/`.sidebar`.

### 23. %%commentbox (floating panel)

- Kind: JS + CSS
- Markup / variants: `%%commentbox`, `%%commentbox-<CamelCaseCaption>`, contextual colour `%%commentbox.primary|success|info|warning|danger` (or as `-arg`, see notes), caption from a leading heading.
- Example: `%%commentbox\nThis is just some sample content. Don't even bother reading it.\n/%`
- More examples (test ids): `commentbox-Caption`, `commentbox-heading-caption`, `commentbox-dot-info`, `commentbox-dash-danger`, `commentbox-primary`, `commentbox-success`, `commentbox-warning`
- What it does: Selector `div[class^=commentbox]` -> `CommentBox` (WB:422; beh/CommentBox.js:40-66): element class reset to `panel-body`, wrapped in `div.commentbox.panel.panel-<ctx>` (ctx via fetchContext). Caption = first `-arg` (deCamelized, as `h4`) else a leading h2/h3/h4 child; placed in `div.panel-heading` with `.panel-title`. CSS less/CommentBox.less:37-51: `float:right; width:@wiki-commentbox-width; .small`.
- Child structure: Block (`div`) form required. Optional leading heading becomes the caption.
- Notes: DISAGREEMENT: the Comment Box page documents `%%commentbox-primary` etc. as colour variants. Code uses sliceArgs()[0] as the caption, so `%%commentbox-info` yields panel-info AND an `h4` caption reading `info`. Use `%%commentbox.info` for colour without caption.

### 24. %%columns (newspaper columns)

- Kind: JS + CSS
- Markup / variants: `%%columns`; CSS modifiers combined with `.`: `.border`, `.hover`, `.raised`, `.vertical-align`, `.sm` (small+main), `.ms` (main+small), `.sms` (25/50/25), `.bg-<colour>`, `.center`, `.indent-N`. Legacy `%%columns-<px>` is NOT supported by Haddock (see notes).
- Example: `%%columns\nContent for the first column.\n----\nContent for the 2nd column.\n----\nContent for the 3rd column.\n/%`
- More examples (test ids): `columns-border`, `columns-hover`, `columns-raised`, `columns-vertical-align`, `columns-sm`, `columns-ms`, `columns-sms`, `columns-bg`, `columns-nested-bg`, `columns-legacy-width`
- What it does: Selector `div[class^=columns]` -> `Columns` (WB:430; beh/Columns.js:46-59): counts direct `hr` children, inserts one leading `hr`, wraps each hr-delimited group in `div.col` with `width: 100/n %`. CSS less/Columns.less:30-98 (`display:flex`, `.col` padding, `.border`, `.hover`, `.vertical-align`, `.sm/.ms/.sms` widths via @wiki-commentbox-ratio).
- Child structure: REQUIRED `----` (hr) separators between columns, as direct children. `columns` must be the FIRST class (`[class^=columns]`). Use `%%hr /%` for a horizontal rule inside a column.
- Notes: The `prefix` option passed at WB:430 is unused by Columns.js; `%%columns-300` only worked in the pre-Haddock template (scripts/jspwiki-commonstyles.js:222-229, total width in px). In Haddock `%%columns-300` still matches (class starts with `columns`) but widths stay equal and `.columns` CSS does not apply (class is `columns-300`).

### 25. %%prettify (syntax colouring with line numbers)

- Kind: JS + CSS
- Markup / variants: `%%prettify` (block div).
- Example: `%%prettify\n{{{\npublic class Fibonacci {\n  private int a = 1, b = 1;\n  public int next() { int t = a; a += b; b = t; return a; }\n}\n}}}\n/%`
- More examples (test ids): `prettify-page-style`
- What it does: Selector `div.prettify pre:not(.prettyprint), div.prettify code:not(.prettyprint)` (WB:447-465): wraps each pre/code in a div with a leading `pre.prettylines` (1..n line numbers), adds `prettyprint`, wraps pre content in `<code>`; then `.once(".prettyprint", prettyPrint)` (WB:476) runs Google Code Prettify (scripts/lib/prettify4mar13.js). CSS less/prettify.less:33-99.
- Child structure: REQUIRED `{{{ ... }}}` preformatted block inside; must be block form (`div.prettify`).
- Notes: Works page-wide via `[{SET page-styles='prettify'}]` because page-content is a div.

### 26. %%prettify-nonum (syntax colouring, no line numbers)

- Kind: JS + CSS
- Markup / variants: `%%prettify-nonum`
- Example: `%%prettify-nonum\n{{{\npublic class Fibonacci {\n  private int a = 1, b = 1;\n  public int next() { int t = a; a += b; b = t; return a; }\n}\n}}}\n/%`
- More examples (test ids): `prettify-nonum-page-style`
- What it does: Selector `[class~=prettify-nonum] pre:not(.prettyprint), [class~=prettify-nonum] code:not(.prettyprint)` (WB:466-474): adds `prettyprint` (+ inner `<code>`), no line numbers; prettyPrint (WB:476).
- Child structure: `{{{ }}}` block inside; any element (span or div).
- Notes: Commonly used page-wide: `[{SET page-styles='prettify-nonum'}]`.

### 27. %%reflection (image reflection)

- Kind: JS
- Markup / variants: `%%reflection`, `%%reflection-<height%>-<n>`
- Example: `%%reflection\n[https://example.com/img/poppy.jpg]\n/%`
- More examples (test ids): `reflection-30-50`, `reflection-imageplugin`
- What it does: Selector `[class^=reflection]` (WB:483-494): args = sliceArgs; calls `img.reflect({height: a0/100, width: a1/100})` on every `img` inside (beh/Element.Reflect.js:32-89): draws a flipped, gradient-faded copy on a canvas below the image; wrapper gets the img's classes.
- Child structure: Needs `<img>` descendants (inline image link or Image plugin).
- Notes: DISAGREEMENT: Reflection Style page says `-<height>-<opacity>`; WB comment says `-<height>-<width>`; reflect() ignores both width and opacity args (opacity fixed 0.5, Element.Reflect.js:36). Default height is 0.33 (not 30%) when no args (NaN falls back, line 35).

### 28. %%zebra / %%zebra-table / %%zebra-&lt;odd&gt;[-&lt;even&gt;] (row striping)

- Kind: JS + CSS
- Markup / variants: `%%zebra`, `%%zebra-table` (CSS `.odd` class), `%%zebra-<colour>` (odd rows), `%%zebra-<odd>-<even>`; colours = named CSS colours or hex WITHOUT `#` (sliceArgs `\w` only).
- Example: `%%zebra\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%`
- More examples (test ids): `zebra-table`, `zebra-eee`, `zebra-pink`, `zebra-eee-fff`, `zebra-ffe0e0-ffff80`, `zebra-fuchsia-6699cc`
- What it does: Selector `.zebra,div[class|=zebra]` (WB:514-523) -> `TableX.Zebra` per table (beh/TableX.Zebra.js:33-64): if first arg is a colour (not `table`) sets row background-color alternately (visible rows only, re-striped on table refresh e.g. after sort/filter); otherwise toggles class `odd`. CSS `[class*=zebra] .odd { background-color:@table-bg-accent }` (less/tables.less:85).
- Child structure: REQUIRED wiki table(s) inside; block form (`div[class|=zebra]`); zebra must be the whole class or start with `zebra-`.

### 29. %%sortable / %%table-sort (sortable tables)

- Kind: JS + CSS
- Markup / variants: `%%sortable`, `%%table-sort` (any position in a table-arg chain, e.g. `%%table-sort-fit-condensed`).
- Example: `%%sortable\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%`
- More examples (test ids): `table-sort`, `sortable-zebra-nested`
- What it does: Selector `.sortable,div[class*=table-]` (WB:525-563). `.sortable` also gets class `table-sort`; the `sort` arg adds `sortable` and creates `TableX.Sort` per table (beh/TableX.Sort.js:38-98): header `th` click handlers, natural sort (Array.NaturalSort), `th.sort/.up/.down` classes + localized titles ('Click to sort'). CSS less/TableX.Sort.less:36-66 (caret arrows).
- Child structure: REQUIRED wiki table with a `||` header row and at least 3 rows total (TableX minSize 3, TableX.Sort.js:59).
- Notes: Multi-class `%%sortable` is matched on `.sortable` anywhere; `%%table-sort` needs a `div` (block form).

### 30. %%table-filter (filter box above tables)

- Kind: JS + CSS
- Markup / variants: `%%table-filter`, combinable in a chain: `%%table-sort-filter-...`.
- Example: `%%table-filter\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%`
- More examples (test ids): `table-sort-filter`, `table-filter-sortable-nested`
- What it does: Same registration (WB:548-551): `TableX.Filter` per table (beh/TableX.Filter.js:38-130) injects `div.form-inline.form-group.cage.filter-input > input.form-control[type=search][placeholder='Enter filter pattern (esc to clear)'] + span.icon-filter` before the table; keyup filters rows by case-insensitive RegExp over cell text, matching cells get `.highlight`. CSS less/TableX.Filter.less:39-49, less/type.less:106-109.
- Child structure: REQUIRED table with at least 5 rows total (options.minSize 5, TableX.Filter.js:43). Block form.

### 31. %%table-&lt;striped|bordered|hover|condensed|fit|noborder&gt;... (Bootstrap table modifiers)

- Kind: JS + CSS
- Markup / variants: Dash-chained args after `table-` in any order: `striped`, `bordered`, `hover`, `condensed`, `fit`, `noborder`, plus `sort`/`filter` (previous entries). e.g. `%%table-striped-bordered-hover-condensed-fit`. `%%table-borderless` is CSS-only (no JS arg).
- Example: `%%table-striped\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%`
- More examples (test ids): `table-bordered`, `table-hover`, `table-condensed`, `table-fit`, `table-noborder`, `table-borderless-css-only`, `table-condensed-fit`, `table-striped-bordered-hover-condensed-fit`, `table-multiclass-condensed-dot-bordered`, `table-page-style`
- What it does: Selector `div[class*=table-]` (WB:525-563): `"table".sliceArgs(el)` args matching `striped|bordered|hover|condensed|fit|noborder` add `table-<arg>` to each contained `table:not(.imageplugin)`. CSS: Bootstrap bs/tables.less:70-124 (`.table-condensed/.table-bordered/.table-striped/.table-hover`) + less/tables.less:30-83 (`.wikitable.table-fit {width:auto}`, `.table-fit .wikitable`, `.table-bordered table`, `.wikitable.table-noborder/.table-borderless`, `.table-striped`).
- Child structure: REQUIRED wiki table inside; block form.
- Notes: Only the FIRST `table-...` class token is parsed (regex in sliceArgs). `%%table-condensed.table-bordered` (Haddock Styles page) therefore only adds `condensed` via JS; bordered still shows because less/tables.less:59 styles `.table-bordered table` on the container. Prefer the dash chain. Page-wide via `[{SET page-styles='table-condensed-fit'}]`.

### 32. %%scrollable / %%scrollable-&lt;px&gt; (max-height pre blocks)

- Kind: JS + CSS
- Markup / variants: `%%scrollable` (240px), `%%scrollable-<N>` (N px).
- Example: `%%scrollable\n{{{\nline 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10\nline 11\nline 12\nline 13\nline 14\nline 15\nline 16\nline 17\nline 18\nline 19\nline 20\nline 21\nline 22\nline 23\nline 24\nline 25\nline 26\nline 27\nline 28\nline 29\nline 30\n}}}\n/%`
- More examples (test ids): `scrollable-150`
- What it does: Selector `[class|=scrollable]` (WB:573-583): every `pre` inside gets `pre-scrollable` (bs/code.less:66, `overflow-y:scroll`) and inline `max-height: <N|240>px`.
- Child structure: Needs `{{{ }}}` pre block(s) inside. `scrollable` must be the whole class or start with `scrollable-` (`|=`); `%%scrollable.small` does not trigger.
- Notes: `%%scrollable-image` also matches `[class|=scrollable]` (arg `image` -> invalid max-height, harmless) -- it is really the CSS-only image style (see scrollable-image).

### 33. %%list-&lt;unstyled|nostyle|hover|group&gt; (list styles)

- Kind: JS + CSS
- Markup / variants: Dash-chained: `%%list-unstyled`, `%%list-nostyle`, `%%list-hover`, `%%list-group`, e.g. `%%list-group-hover`. Also usable as extra class `%%collapse.list-group`.
- Example: `%%list-unstyled\n* List item 1\n* List item 2\n** List item 21\n* List item 3\n/%`
- More examples (test ids): `list-nostyle`, `list-hover`, `list-group`, `list-group-hover`
- What it does: Selector `[class*=list-]` (WB:607-629): args matching `unstyled|hover|group|nostyle` add `list-<arg>` to every contained ul/ol; `group` also adds `list-group-item` to each li. CSS bs/type.less:171 (`.list-unstyled`), bs/list-group.less:10-130, less/type.less:397-422 (`.list-hover`, `.list-nostyle`).
- Child structure: REQUIRED wiki list(s) inside.

### 34. %%label / %%label-&lt;context&gt; (Bootstrap labels)

- Kind: JS + CSS
- Markup / variants: `%%label`, `%%label-default|primary|success|info|warning|danger`, `%%label.rounded` (pill shape, less/type.less:168).
- Example: `%%label Default/%`
- More examples (test ids): `label-default`, `label-primary`, `label-success`, `label-info`, `label-warning`, `label-danger`, `label-rounded`
- What it does: Selector `[class^=label]` (WB:635-639): adds `"label".fetchContext(el)` => `label label-<ctx>` (default `label-default`). CSS bs/labels.less:5-64.
- Child structure: Inline text (span).
- Notes: `label` must be the first class.

### 35. %%tip / %%tip-&lt;Caption&gt; (hover tooltips)

- Kind: JS + CSS
- Markup / variants: `%%tip ... /%` (caption 'More...'), `%%tip-<CamelCaseCaption> ... /%`.
- Example: `%%tip\nLorem ipsum dolor sit amet, consectetuer adipiscing elit.\n/%`
- More examples (test ids): `tip-MoreInfo`, `tip-inline`
- What it does: `.once("span[class^=tip],div[class^=tip]")` (WB:660-673): caption = `className.split("-")[1]` deCamelized (default localized `tip.default.title` = 'More...', templates/default.properties:700); wraps the tip in `a.tip-link` showing the caption; `Tips()` (scripts/moo-extend/Tips.js) shows the body as a Bootstrap tooltip on hover. CSS less/Tips.less:54-61 (`.tip-link` dotted underline, body hidden), bs/tooltip.less.
- Child structure: Span (inline) or div (block) body.

### 36. %%magnify (magnifying glass on images)

- Kind: JS + CSS
- Markup / variants: `%%magnify <img> /%`, Image plugin `class='magnify'`.
- Example: `%%magnify\n[https://example.com/img/poppy.jpg]\n/%`
- More examples (test ids): `magnify-imageplugin`
- What it does: `.once(".magnify img", Magnify)` (WB:684; beh/Magnify.js:29-75): one `div.magnifier` appended to body; mousemove/touchmove over images shows a round loupe with the image at natural size as background. CSS less/Magnify.less:29-44.
- Child structure: Needs `<img>` descendants.

### 37. %%dropcaps

- Kind: JS + CSS
- Markup / variants: `%%dropcaps`
- Example: `%%dropcaps\nThe practice of using a large letter to mark the start of a text has been around for almost two thousand years.\n/%`
- What it does: Selector `div.dropcaps` (WB:694-707): if the first child node is a text node, removes its first character and injects `span.dropcaps` with it. CSS less/type.less:666-678 (float, large font).
- Child structure: Block form; content must START with plain text (not markup).
- Notes: Editor cssDlg has a commented-out `drop-caps` entry; the working class is `dropcaps`.

### 38. %%add-css (inject page CSS)

- Kind: JS
- Markup / variants: `%%add-css <css> /%`, `%%add-css [OtherWikiPage] /%` (load all `div.add-css` blocks from that page).
- Example: `%%add-css\n.marker { display:block; background: gold; padding:1em; }\n/%\n%%marker\nThis text should be a yellow box.\n/%`
- More examples (test ids): `add-css-inline`, `add-css-remote-page`, `add-css-url-attachment`
- What it does: Selector `.add-css` -> `AddCSS` (WB:715; beh/AddCSS.js:39-127): concatenates innerHTML, sanitizes (only Google-Fonts `@import`, `data:image/svg+xml`, and wiki-attachment/inline-image `url(...)` allowed; other url()/@import/expression/behavior -> `invalid`; strips `<p>`; unescapes &amp;/&lt;/&gt;) and replaces the element with `<style>`. Inside `.sidebar` the style is inserted at top of body (global). If the content starts with a wiki page link, fetches that page via Request.HTML filtered by `div.page-content div.add-css`.
- Child structure: CSS text; `[` must be escaped as `[[` for attribute selectors; wiki links allowed inside `url(...)`.

### 39. %%reveal / %%invisibles (show tabs & line breaks)

- Kind: JS + CSS
- Markup / variants: `%%reveal`, `%%invisibles`
- Example: `%%reveal\n{{{\nif(flag){\n\tint tmp = a;\n\treturn a;\n}\n}}}\n/%`
- More examples (test ids): `invisibles`
- What it does: Selector `.invisibles pre, .reveal pre` (WB:734-743): wraps every `\t`, `\n`, `\r` in pre content with `span.token.tab/lf/cr`. CSS less/Invisibles.less:25-31 renders them as ↳ ␊ ␍ glyphs.
- Child structure: Needs `{{{ }}}` pre inside.

### 40. wiki-slides (page-level slide grouping)

- Kind: JS (page-styles only)
- Markup / variants: Page-level only: `[{SET page-styles='wiki-slides'}]`.
- Example: `[{SET page-styles='wiki-slides'}]\n!Slide one\nFirst.\n----\n!Slide two\nSecond.`
- What it does: `.once(".page-content.wiki-slides")` (WB:750-758): inserts a leading hr and groups page-content children between `----` rules into `div.slide`. No LESS in build.less styles `.slide`.
- Child structure: Page split by `----`.
- Notes: Selector requires the class ON `.page-content`, so `%%wiki-slides` blocks do nothing.

### 41. %%bg (background image) + modifiers

- Kind: JS + CSS
- Markup / variants: `%%bg [image] /%`, `%%bg [{Image src='..'}] /%`, `[{Image src='..' class='bg'}]`; modifiers combined with `.`: `.cover`, `.contain`, `.fixed`, `.clip-text`, `.top`, `.bottom`, `.left`, `.right`, `.dark`, `.light`, `.kenburns`, plus any image filter class (`.blend`, `.hue-rotate-3`, `.fliph`...).
- Example: `%%default\n%%bg [https://example.com/img/poppy.jpg] /%\n%%lead.text-white.center\n__Poppy__\n/%\n/%`
- More examples (test ids): `bg-imageplugin`, `bg-imageplugin-class`, `bg-cover`, `bg-contain`, `bg-fixed`, `bg-dark`, `bg-light`, `bg-kenburns`, `bg-top-left`, `bg-bottom-right`, `bg-clip-text`, `bg-in-column`
- What it does: Selector `.bg > table.imageplugin img, .bg > img` (WB:809-838): the parent of the `.bg` element gets `has-background` and its children are grouped into `div.bg-overlay.clearfix`; a `span` with the bg element's classes and `background-image:url(img)` is inserted before it. CSS less/type.less:307-341 (`.bg > img {display:none}`, `.has-background > .bg` absolute fill, `.cover/.contain/.fixed/.clip-text/.top/.bottom/.left/.right`, `.bg-overlay` z-index), less/type.less:240-241 (`.bg.dark + .bg-overlay` white text, `.bg.light + .bg-overlay` black text), less/type.less:208-209 (`.bg.kenburns` animation).
- Child structure: REQUIRED image child; the `%%bg` must be INSIDE the container that should receive the background (e.g. inside `%%default` or a column).
- Notes: Background Styles page also uses `%%bg-pattern-1`, `%%bg-gradient-1`, `%%bg-mygradient` -- those are defined by `%%add-css` on that page, not by Haddock LESS.

### 42. %%caption / %%caption-arrow / %%caption-overlay (image captions)

- Kind: JS + CSS
- Markup / variants: `%%caption`, `%%caption-arrow`, `%%caption-overlay` (+ other classes, copied onto the caption).
- Example: `%%caption\n[https://example.com/img/poppy.jpg]\nMore __caption__ content\n/%`
- More examples (test ids): `caption-imageplugin`, `caption-arrow`, `caption-arrow-inline`, `caption-overlay`, `caption-overlay-inline`
- What it does: Selectors `[class^=caption] > .imageplugin` and `[class^=caption] > img.inline` (WB:877-905). Image plugin: the wrapper content becomes a `<caption>` of the imageplugin table (class copied). Inline image: builds `<figure>` with the img and a `<figcaption>` holding the remaining wrapper content (class copied). CSS less/ImagePlugin.less:42-111 (`figure`, `figcaption`, `.caption-arrow` speech-bubble, `.caption-overlay` centered over the image).
- Child structure: REQUIRED image as a direct child followed by caption text/markup.

### 43. %%flip (horizontal card flip)

- Kind: JS + CSS
- Markup / variants: `%%flip`, args `-h<px>` (height, default 150px), `-w<px>` (width, default 100%), then up to two face styles `none|default|success|info|warning|danger` (front, back; default `default`). e.g. `%%flip-h48-w240-info-danger`, `%%flip-h48-w240-none-none`.
- Example: `%%flip\n!Front\nFront face.\n----\n!Back\nBack face.\n/%`
- More examples (test ids): `flip-h48-w240-info-danger`, `flip-none-none`, `flip-success`, `flip-primary-ignored`
- What it does: Selector `div[class|=flip]` -> `Flip {prefix:"flip"}` (WB:941; beh/Flip.js:40-75): only if the element has exactly ONE direct `hr` child: wraps in `div.flip-container` (width/height inline), adds `flip`, groups the two halves into `div.face` with the face style class (contextual box CSS, less/type.less:731-752). Hover flips (CSS 3D, less/Flip.less:48-97).
- Child structure: REQUIRED exactly one `----` separating front and back. Block form; class must be `flip` or start with `flip-` (so `%%fliph` image style is not matched).
- Notes: DISAGREEMENT: WB comment (938) and Flip Style page list `primary` and `error` face styles; Flip.js:55 regex only accepts `none|default|success|info|warning|danger` -- `primary`/`error` are ignored.

### 44. %%flop (vertical card flip)

- Kind: JS + CSS
- Markup / variants: Same args as flip.
- Example: `%%flop\n!Front\nFront face.\n----\n!Back\nBack face.\n/%`
- More examples (test ids): `flop-h48-w240-info-danger`
- What it does: Selector `div[class|=flop]` -> `Flip {prefix:"flop"}` (WB:942); CSS rotates on the X axis (less/Flip.less:88-95).
- Child structure: Exactly one `----`.

### 45. %%default / %%success / %%information / %%info / %%warning / %%error / %%danger (contextual boxes)

- Kind: CSS only
- Markup / variants: Block (div) or inline (span). Aliases: `information`=`info`, `error`=`danger`.
- Example: `%%default\nDefault block.\n/%`
- More examples (test ids): `box-success`, `box-information`, `box-info`, `box-warning`, `box-error`, `box-danger`, `box-default-inline`, `box-success-inline`, `box-info-inline`, `box-warning-inline`, `box-error-inline`
- What it does: less/type.less:731-755: all use Bootstrap `.alert` padding/border; `.default` = pre-block colours, `.success` = alert-success, `.info,.information` = alert-info, `.warning` = alert-warning, `.error,.danger` = alert-danger. `span.<ctx>` renders inline (padding .05em .25em, no border except default).
- Child structure: None.

### 46. %%text-&lt;context&gt; (Bootstrap text colours)

- Kind: CSS only
- Markup / variants: `%%text-primary|success|info|warning|danger|muted`
- Example: `%%text-primary primary text/%`
- More examples (test ids): `text-success`, `text-info`, `text-warning`, `text-danger`, `text-muted`
- What it does: bs/type.less:102-119 (`.text-emphasis-variant`).
- Child structure: None.

### 47. %%text-&lt;named colour&gt; (+ .shadow)

- Kind: CSS only
- Markup / variants: `%%text-aqua|blue|navy|teal|green|olive|lime|yellow|orange|red|fuchsia|purple|maroon|white|silver|gray|grey|black`; `%%text-white.shadow`, `%%text-black.shadow`.
- Example: `%%text-aqua aqua text/%`
- More examples (test ids): `text-blue`, `text-navy`, `text-teal`, `text-green`, `text-olive`, `text-lime`, `text-yellow`, `text-orange`, `text-red`, `text-fuchsia`, `text-purple`, `text-maroon`, `text-white`, `text-silver`, `text-gray`, `text-grey`, `text-black`, `text-white-shadow`, `text-black-shadow`
- What it does: less/type.less:261-277 (colours from less/variables.less); `.text-white.shadow`/`.text-black.shadow` text-shadow (type.less:243-248); `span/div.text-white|black` (type.less:240-241).
- Child structure: None.

### 48. %%bg-&lt;context&gt; (Bootstrap backgrounds)

- Kind: CSS only
- Markup / variants: `%%bg-primary|success|info|warning|danger`
- Example: `%%bg-primary\nbg-primary block\n/%`
- More examples (test ids): `bg-success`, `bg-info`, `bg-warning`, `bg-danger`
- What it does: bs/type.less:124-141 (`.bg-variant`), overridden with text colours in less/type.less:256-259; all `[class*=bg-]:not(.columns)` get padding and inherit link colour (type.less:251-254).
- Child structure: None.

### 49. %%bg-&lt;named colour&gt;

- Kind: CSS only
- Markup / variants: `%%bg-aqua|blue|navy|teal|green|olive|lime|yellow|orange|red|fuchsia|purple|maroon|white|silver|gray|grey|black`
- Example: `%%bg-aqua\nbg-aqua block\n/%`
- More examples (test ids): `bg-blue`, `bg-navy`, `bg-teal`, `bg-green`, `bg-olive`, `bg-lime`, `bg-yellow`, `bg-orange`, `bg-red`, `bg-fuchsia`, `bg-purple`, `bg-maroon`, `bg-white`, `bg-silver`, `bg-gray`, `bg-grey`, `bg-black`, `bg-inline`
- What it does: less/type.less:279-295 (background + contrasting text colour).
- Child structure: None.
- Notes: Haddock Styles page markup has stray `}}}` after some names (`%%bg-yellow}}}`) which the parser strips as invalid class chars (JSPWikiMarkupParser.java:1465-1466) -- a page typo, not a style.

### 50. Alignment & text transform

- Kind: CSS only
- Markup / variants: `%%text-left`, `%%text-right`, `%%text-center`, `%%center`, `%%text-justify`, `%%justify`, `%%text-nowrap`, `%%nowrap`, `%%text-lowercase`, `%%text-uppercase`, `%%text-capitalize`, `%%text-smallcaps`.
- Example: `%%text-left\nThis is just some sample content. Don't even bother reading it.\n/%`
- More examples (test ids): `text-right`, `text-center`, `center`, `text-justify`, `justify`, `text-nowrap`, `nowrap`, `text-lowercase`, `text-uppercase`, `text-capitalize`, `text-smallcaps`
- What it does: bs/type.less:90-99; less/type.less:648-662 (`.text-smallcaps`, `.center` also left-aligns nested tables, `.justify`), less/type.less:726 (`.nowrap`).
- Child structure: None.

### 51. %%lead / %%small / %%sub / %%sup / %%strike / %%mark / %%ltr / %%rtl / %%h1-%%h6

- Kind: CSS only
- Markup / variants: `%%lead`, `%%small`, `%%sub`, `%%sup`, `%%strike`, `%%mark`, `%%ltr`, `%%rtl`, `%%h1` .. `%%h6`.
- Example: `%%lead\nLarger lead text.\n/%`
- More examples (test ids): `small`, `sub`, `sup`, `strike`, `mark`, `ltr`, `rtl`, `h1`, `h2`, `h3`, `h4`, `h5`, `h6`
- What it does: `.lead` bs/type.less:62 + font-family override less/type.less:89-91; `.small` bs/type.less:78-81 (and `.small pre` less/type.less:373); `.sup/.sub` relative-positioned small text that does not change line-height (less/type.less:640-646); `.strike` (type.less:653); `.mark` bs/type.less:83-87 + less/type.less:106-109; `.ltr/.rtl` direction (type.less:712-713); `.h1-.h6` heading look without TOC entry (bs/type.less:10).
- Child structure: None.

### 52. %%badge

- Kind: CSS only
- Markup / variants: `%%badge <n> /%`
- Example: `Inbox %%badge 24/%`
- What it does: bs/badges.less:7-66 (rounded count bubble).
- Child structure: Inline.

### 53. %%icon-&lt;name&gt; (FontJspwiki icons)

- Kind: CSS only
- Markup / variants: `%%icon-<name> /%` for the 115 names in styles/haddock/fontjspwiki/icons.less (home, search, user, group, users, bookmark, refresh, repeat, undo, picture, tint, plus, external-link, signout, signin, rss, wrench, filter, link, paper-clip, euro, slimbox, expand, columns, leanpub, acl, unlock-alt, file-*-o, puzzle-piece, pencil, ellipsis(-v), heart, star(-o), trash-o, align-left|center|right|justify, dedent, indent, list-ul, list-ol, tag, location, map-marker, warning, bullhorn, flash, bolt, info, lightbulb-o, smile(-o), frown(-o), meh(-o), error, bomb, pie-chart, ...).
- Example: `%%icon-user /%`
- More examples (test ids): `icon-home`, `icon-search`, `icon-slimbox`, `icon-star`, `icon-heart`, `icon-paper-clip`, `icon-file-pdf-o`, `icon-all`
- What it does: `[class^="icon-"], [class*=" icon-"]` sets font-family FontJspwiki (fontjspwiki/core.less:22-38); each `.icon-<name>:before` content glyph (fontjspwiki/icons.less). The JS icon behavior in WB:593-600 is commented out.
- Child structure: Empty inline span.
- Notes: Icon Style page uses names like `icon-file-pdf-o`, all present in icons.less.

### 54. %%under-construction

- Kind: CSS only
- Markup / variants: `%%under-construction /%`
- Example: `%%under-construction /%`
- What it does: less/type.less:771-786: full-width animated yellow striped progress bar with ':after' text 'UNDER CONSTRUCTION'.
- Child structure: Empty.

### 55. %%hidden / %%hide / %%invisible / %%show + responsive %%hidden-xs...

- Kind: CSS only
- Markup / variants: `%%hidden`, `%%hide`, `%%invisible`, `%%show`, `%%hidden-xs|sm|md|lg|print`, `%%visible-*`.
- Example: `%%hidden\nhidden content\n/%`
- More examples (test ids): `hide`, `invisible`, `show`, `hidden-xs`, `hidden-print`
- What it does: bs/utilities.less:27-50 (`.hide`/`.hidden` display:none !important, `.invisible` visibility:hidden, `.show` display:block); bs/responsive-utilities.less:134-194.
- Child structure: None.

### 56. %%pull-left / %%pull-right / %%center-block / %%clearfix

- Kind: CSS only
- Markup / variants: `%%pull-left`, `%%pull-right` (combine with `.size-NN`, e.g. `%%size-30.pull-right.bg-red`), `%%center-block`, `%%clearfix`.
- Example: `%%size-30.pull-right.bg-red\nFloated right, 30% wide.\n/%`
- More examples (test ids): `pull-left`, `center-block`, `clearfix`
- What it does: bs/utilities.less:9-20.
- Child structure: None.

### 57. %%border / %%hover / %%raised / %%rounded / %%circle

- Kind: CSS only
- Markup / variants: `%%border`, `%%hover`, `%%raised`, `%%rounded`, `%%circle` (images: applies to `> img` too).
- Example: `%%border\nBordered block\n/%`
- More examples (test ids): `hover`, `raised`, `rounded`, `circle`
- What it does: less/type.less:162-176 (border, radius, 50% radius, shadow), less/type.less:460 (`.hover` background), Columns.less:77-81 (with columns).
- Child structure: None.

### 58. %%size-20 .. %%size-90

- Kind: CSS only
- Markup / variants: `%%size-20`, `-30`, `-40`, `-50`, `-60`, `-70`, `-80`, `-90`
- Example: `%%size-20.bg-silver\n20% wide\n/%`
- More examples (test ids): `size-30`, `size-40`, `size-50`, `size-60`, `size-70`, `size-80`, `size-90`
- What it does: less/type.less:226-238 (width N% !important; inline-block; images inside fill 100%).
- Child structure: None.

### 59. %%indent-1 / -2 / -3

- Kind: CSS only
- Markup / variants: `%%indent-1`, `%%indent-2`, `%%indent-3`
- Example: `%%indent-1\nindented 1\n/%`
- More examples (test ids): `indent-2`, `indent-3`
- What it does: less/type.less:426-428 (margin-left = 1..3 x @list-item-indent).
- Child structure: None.

### 60. %%hr / %%page-break / %%tree

- Kind: CSS only
- Markup / variants: `%%hr /%` (rule inside columns), `%%page-break /%`, `%%tree` (list drawn as a tree).
- Example: `%%columns\nAbove\n%%hr /%\nBelow\n----\nSecond column\n/%`
- More examples (test ids): `page-break`, `tree`
- What it does: `.hr` less/type.less:153-159; `.page-break` type.less:694-709 (dashed line, 'page break' on hover); `.tree` connecting lines type.less:117-147.
- Child structure: `%%tree` needs a nested list.

### 61. Image effect styles

- Kind: CSS only
- Markup / variants: `%%light`, `%%dark`, `%%blur`, `%%invert`, `%%sepia`, `%%blend`, `%%blend2`, `%%grayscale`, `%%saturate-2`, `%%saturate-8`, `%%hue-rotate-1|2|3`, `%%brightness`, `%%contrast-2`, `%%contrast-10`, `%%fliph`, `%%flipv`, `%%fliphv`, `%%kenburns` (animated zoom/pan).
- Example: `%%light [https://example.com/img/poppy.jpg] /%`
- More examples (test ids): `img-dark`, `img-blur`, `img-invert`, `img-sepia`, `img-blend`, `img-blend2`, `img-grayscale`, `img-saturate-2`, `img-saturate-8`, `img-hue-rotate-1`, `img-hue-rotate-2`, `img-hue-rotate-3`, `img-brightness`, `img-contrast-2`, `img-contrast-10`, `img-fliph`, `img-flipv`, `img-fliphv`, `img-kenburns`
- What it does: less/type.less:179-222 (CSS filters, mix-blend-mode, scale transforms, @keyframes kenburns).
- Child structure: Wrap images (or apply via Image plugin `class=`).

### 62. %%scrollable-image / %%scrollable-img

- Kind: CSS only
- Markup / variants: `%%scrollable-image`, `%%scrollable-img`
- Example: `%%scrollable-image\n[https://example.com/img/poppy.jpg]\n/%`
- More examples (test ids): `scrollable-img`
- What it does: less/type.less:620-625: container `overflow:scroll`, `img.inline` keeps natural size (no responsive shrink).
- Child structure: Inline image inside.
- Notes: Also matched by the scrollable JS selector (harmless).

### 63. %%interwiki-raw / -reader / -edit / -group

- Kind: CSS only
- Markup / variants: `%%interwiki-raw Raw/%`, `%%interwiki-reader Reader/%`, `%%interwiki-edit ..`, `%%interwiki-group ..`
- Example: `The %%interwiki-raw Raw/% view`
- More examples (test ids): `interwiki-reader`, `interwiki-edit`, `interwiki-group`
- What it does: less/type.less:499-555: appends the same ::after badge/icon used for Raw:/Reader:/Edit:/Group: interwiki links (used on the Haddock Template page).
- Child structure: Inline.

### 64. %%btn + %%btn-&lt;context|size&gt; (Bootstrap buttons)

- Kind: CSS only
- Markup / variants: `%%btn.btn-default|primary|success|info|warning|danger|link`, sizes `.btn-lg|btn-sm|btn-xs`, `.btn-block`; or on links `[text|Page|class='btn btn-xs btn-primary']`.
- Example: `%%btn.btn-info.btn-xs Button /%`
- More examples (test ids): `btn-primary`, `btn-link-class`
- What it does: bs/buttons.less:9-157.
- Child structure: Inline.

### 65. Misc CSS classes (lesser-known)

- Kind: CSS only
- Markup / variants: `%%signature`, `%%feed`, `%%changenote`, `%%accesskey`, `%%tangle-<x>`, `%%list-inline`, `%%dl-horizontal`, `%%initialism`, `%%blockquote-reverse`, `%%panel.panel-<ctx>`.
- Example: `%%signature\nJohn Doe, 2026-09-12\n/%`
- More examples (test ids): `list-inline`, `dl-horizontal`, `initialism`, `tangle`, `panel`
- What it does: `.signature` weblog comment signature with leading em-dash (less/WeblogPlugin.less:126-132; also the editor 'sign' snippet `%%signature\nname, date\n/%`); `.feed` RSS icon (type.less:571-577); `.changenote` (722); `.accesskey` underline (720); `[class^=tangle-]` yellow bg (728); Bootstrap `.list-inline` (bs/type.less:177), `.dl-horizontal` (209), `.initialism` (239), `.blockquote-reverse` (278), panels (bs/panels.less).
- Child structure: `list-inline` needs a list; `dl-horizontal` a `;term:def` list.
- Notes: Rarely used in content; included for completeness.

### 66. %%xflow -- NOT defined in Haddock

- Kind: none
- Markup / variants: `%%xflow`
- Example: `%%xflow\n{{{\nxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n}}}\n/%`
- What it does: Only mentioned in a comment block (less/type.less:345-358); no `.xflow` rule exists in any Haddock LESS file and no behavior. The editor cssDlg entry is commented out. Renders as a plain div.
- Child structure: -
- Notes: Legacy (pre-Haddock) style; listed so a renderer can decide whether to support it.

### 67. %%(css) and %%class(css) -- parser baseline, not a Haddock style

- Kind: parser
- Markup / variants: `%%(letter-spacing:3px;) text /%`, `%%class1.class2(color:red;) text /%`
- Example: `%%(letter-spacing:3px;) Hi there! /%`
- More examples (test ids): `class-plus-css`
- What it does: JSPWikiMarkupParser.java:1441-1525: `(...)` becomes the style attribute (rejected if it contains `javascript:`); `.` separates classes; invalid class chars stripped.
- Child structure: -
- Notes: Included as a control case for renderers.

## Disagreements between code and docs (code wins)

- `%%commentbox-<context>` (Comment Box page, Haddock Styles page uses `%%commentbox-info`): code takes the first arg as a CAPTION, so a heading reading `info` appears; use `%%commentbox.info`.
- `%%graphbar` (Haddock Styles page) / `graphBar` (editor cssDlg) / `%%gbBar` (GraphBar.js comment): code requires `graphBars` container + `gBar` values.
- `%%carousel-auto` (WB comment): no code; `.carousel` selector does not match it; cycling is always on.
- `%%progress-after` (WB comment): not implemented (parsed as a colour, ignored).
- `%%flip-...-primary|error` (WB comment + Flip Style page): Flip.js regex ignores `primary` and `error`.
- `%%reflection-<h>-<opacity>` (Reflection Style page) vs `-<h>-<width>` (WB comment): reflect() uses only height; opacity fixed at 0.5; default height 33%.
- `%%tab` listed as a style on Haddock Styles page: no `.tab` behavior; `tab-<Name>` only as panes.
- `%%columns-<px>` (legacy): Haddock Columns.js ignores args (widths always equal).
- `%%table-condensed.table-bordered` (Haddock Styles page): only the first `table-` token is parsed by JS; bordered works only via container CSS.
- `%%pie` / `%%pie2`: registered in WB but `Pie.less` is commented out of less/build.less:152 -- no visual.
- `%%xflow`: documented in a LESS comment only; no rule.
- Haddock Styles page `%%bg-yellow}}}` etc.: page typo, the `}}}` is stripped by the parser.

## Test corpus

Valid JSON: style/variant id -> JSPWiki input. Image URLs are placeholders (`https://example.com/img/...`); inputs using `[{Image src='poppy.jpg'}]` or `[Main/...]` assume an attachment exists; `[Main]`/`[About]` assume existing pages. Tables have 6 rows so both Sort (min 3) and Filter (min 5) activate.

```json
{
  "progress": "%%progress 50 /%",
  "progress-value-max": "%%progress 50/75 /%",
  "progress-inside": "%%progress-inside 50 /%",
  "progress-red-striped": "%%progress-red-striped 50 /%",
  "progress-danger-inside-active": "%%progress-danger-inside-active 70 /%",
  "progress-success-inside": "%%progress-success-inside 40 /%",
  "progress-Gold-inside": "%%progress-Gold-inside 30 /%",
  "progress-hexcolor-inside": "%%progress-ff1eb2-inside 60 /%",
  "pie": "%%pie 20% /%",
  "pie-red-blue": "%%pie-red-blue 20% /%",
  "pie-red-blue-r50": "%%pie-red-blue-r50 20% /%",
  "pie2": "%%pie2 35 /%",
  "graphBars-basic": "%%graphBars\n%%gBar 25 /%\n%%gBar 50 /%\n%%gBar 100 /%\n/%",
  "graphBars-inline-max150": "%%graphBars-max150 %%gBar 100/% /%",
  "graphBars-success": "%%graphBars-max150-success %%gBar 100/% /%",
  "graphBars-info": "%%graphBars-max150-info %%gBar 100/% /%",
  "graphBars-warning": "%%graphBars-max150-warning %%gBar 100/% /%",
  "graphBars-danger": "%%graphBars-max150-danger %%gBar 100/% /%",
  "graphBars-striped": "%%graphBars-max150-striped %%gBar 100/% /%",
  "graphBars-active": "%%graphBars-max150-active-success %%gBar 100/% /%",
  "graphBars-two-colors-blend": "%%graphBars-DarkSeaGreen-GoldenRod-max150\n| apple | %%gBar 20 /%\n| pear | %%gBar 40 /%\n| banana | %%gBar 60 /%\n/%",
  "graphBars-gauge": "%%graphBars-max150-ffff00-669900-gauge\n| apple | %%gBar 20 /%\n| banana | %%gBar 60 /%\n| strawberry | %%gBar 120 /%\n| cherry | %%gBar 49 /%\n/%",
  "graphBars-progress": "%%graphBars-info-progress-max150\n| apple | %%gBar 20 /%\n| pear | %%gBar 40 /%\n| banana | %%gBar 60 /%\n| strawberry | %%gBar 120 /%\n/%",
  "graphBars-vertical-inside": "%%graphBars-ff0-690-vertical-max50-min20-inside\n| Quarterly sales: %%gBar 20/% %%gBar 120/% %%gBar 60/% %%gBar 75/%\n/%",
  "graphBars-minv-maxv": "%%graphBars-min50-max150-minv0-maxv120-warning\n%%gBar 30 /%\n%%gBar 90 /%\n/%",
  "graphBars-named-table-column": "%%graphBarsWeight-max150-DarkSeaGreen-GoldenRod-inside\n||Category || Weight || Length\n| apple | 20 | 20\n| pear | 40 | 10\n| banana | 60 | 5\n| strawberry | 49 | 7\n| cherry | 37 | 12\n/%",
  "graphBars-named-gbar": "%%graphBarsCost-max150\n%%gBarCost 10 /% %%gBar 999 /% %%gBarCost 30 /%\n/%",
  "tabbedSection-panes": "%%tabbedSection\n%%tab-FirstTab\nFirst tab content.\n/%\n%%tab-SecondTab\nSecond tab content.\n/%\n/%",
  "tabbedSection-headings": "%%tabbedSection\n!First Tab\nFirst tab content.\n!Second Tab\nSecond tab content.\n/%",
  "tabs-headings": "%%tabs\n!First Tab\nFirst tab content.\n!Second Tab\nSecond tab content.\n/%",
  "tabs-panes": "%%tabs\n%%tab-FirstTab\nFirst tab content.\n/%\n%%tab-SecondTab\nSecond tab content.\n/%\n/%",
  "tabs-h3-headings": "%%tabs\n!!Tab One\nOne.\n!!Tab Two\nTwo.\n!!Tab Three\nThree.\n/%",
  "tabs-preselect-active-pane": "%%tabs\n%%tab-First\nFirst.\n/%\n%%tab-Second.active\nSecond (initially active).\n/%\n/%",
  "pills-headings": "%%pills\n!First Tab\nFirst tab content.\n!Second Tab\nSecond tab content.\n/%",
  "pills-panes": "%%pills\n%%tab-FirstTab\nFirst tab content.\n/%\n%%tab-SecondTab\nSecond tab content.\n/%\n/%",
  "accordion": "%%accordion\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%",
  "accordion-panes": "%%accordion\n%%tab-FirstTopic\nBody one.\n/%\n%%tab-SecondTopic\nBody two.\n/%\n/%",
  "accordion-closed": "%%accordion-closed\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%",
  "accordion-danger": "%%accordion-danger\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%",
  "accordion-success-close": "%%accordion-success-close\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%",
  "leftAccordion": "%%leftAccordion\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%",
  "left-accordion": "%%left-accordion\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%",
  "leftAccordion-info": "%%leftAccordion-info\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%",
  "rightAccordion": "%%rightAccordion\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%",
  "right-accordion": "%%right-accordion\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%",
  "tabbedAccordion": "%%tabbedAccordion\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%",
  "tabbed-accordion": "%%tabbed-accordion\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%",
  "pillsAccordion": "%%pillsAccordion\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%",
  "pills-accordion": "%%pills-accordion\n!Tab1\nBody one.\n!Tab2\nBody two.\n/%",
  "category": "%%category [Main] /%",
  "category-multi": "See also %%category [Main] and [About] /%",
  "alert": "%%alert\nALERT\\\\\nThis is just some sample content.\n/%",
  "alert-danger": "%%alert.alert-danger\nOh snap! Change a few things up.\n/%",
  "alert-success": "%%alert.alert-success\nWell done!\n/%",
  "alert-info": "%%alert.alert-info\nHeads up!\n/%",
  "alert-warning": "%%alert.alert-warning\nBest check yourself.\n/%",
  "alert-warning-css-only": "%%alert-warning\nCSS colours only, no close button.\n/%",
  "quote": "%%quote\nThis is just some sample quote content.\n%%small Someone famous in Source Title /%\n/%",
  "quote-inline": "He said %%quote hello there /% and left.",
  "caps": "%%caps SOME Mixed CASE Text /%",
  "viewer-vimeo": "%%viewer\n[Man Eater on VIMEO|https://vimeo.com/44866791]\n/%",
  "viewer-youtube": "%%viewer\n[Flat Life|https://www.youtube.com/watch?v=YMkHBGWFysY]\n/%",
  "viewer-image": "%%viewer\n[https://example.com/img/poppy.jpg]\n/%",
  "viewer-external-site": "%%viewer\n[Apache JSPWiki|https://jspwiki-wiki.apache.org]\n/%",
  "viewer-inline-span": "%%viewer [Man Eater|https://vimeo.com/44866791] /%",
  "viewer-link-class": "[Man Eater on VIMEO|https://vimeo.com/44866791|class='viewer']",
  "maps": "%%maps Atomium, Brussels, Belgium /%",
  "map": "%%map 1600 Amphitheatre Parkway, Mountain View /%",
  "slimbox-link": "[Bootstrap|http://getbootstrap.com/|class='slimbox-link']",
  "slimbox": "%%slimbox\n* [Poppy|https://example.com/img/poppy.jpg]\n* [Man Eater|https://vimeo.com/44866791]\n* [Main]\n/%",
  "slimbox-table": "%%slimbox\n|[https://example.com/img/poppy.jpg] |[Tomatoes are red|https://example.com/img/tomato.png]\n/%",
  "lightbox": "%%lightbox\n[Poppy|https://example.com/img/poppy.jpg] [Tomato|https://example.com/img/tomato.png]\n/%",
  "slimbox-attachments": "%%slimbox-attachments\n[Main/poppy.jpg] [Main/report.pdf] [External|https://example.com]\n/%",
  "slimbox-link-class": "[Bootstrap|http://getbootstrap.com/|class='slimbox']",
  "carousel": "%%carousel\n[https://example.com/img/poppy.jpg]\n[https://example.com/img/tomato.png]\n[Man Eater|https://vimeo.com/44866791]\n/%",
  "carousel-auto-doc-only": "%%carousel-auto\n[https://example.com/img/poppy.jpg]\n[https://example.com/img/tomato.png]\n/%",
  "collapse-ul": "%%collapse\n* List item 1\n* List item 2\n** List item 21\n** List item 22\n* List item 3\n/%",
  "collapse-ol-initially-closed": "%%collapse\n# list item 1\n## list item 1.1\n### list item 1.1.1\n# list item 2\n/%",
  "collapse-mixed": "%%collapse\n* Europe\n** France\n*** Paris\n** Belgium\n### Brussel\n### Peulis\n* Australia\n** Sydney\n/%",
  "collapse-list-group": "%%collapse.list-group\n* item 1\n** item 11\n* item 2\n/%",
  "collapse-list-nostyle": "%%collapse.list-nostyle\n* item 1\n** item 11\n* item 2\n/%",
  "collapse-tree": "%%collapse.tree\n* item 1\n** item 11\n* item 2\n/%",
  "collapsebox": "%%collapsebox\n! Title of the box\nHere is the body of the box.\n/%",
  "collapsebox-closed": "%%collapsebox-closed\n! Title of the closed box\nHere is the body.\n/%",
  "collapsebox-dot-closed": "%%collapsebox.closed\n! Closed via .closed\nBody.\n/%",
  "collapsebox-info": "%%collapsebox.info\n!Info\nBody.\n/%",
  "collapsebox-default": "%%collapsebox.default\n!Default\nBody.\n/%",
  "collapsebox-success": "%%collapsebox.success\n!Success\nBody.\n/%",
  "collapsebox-warning": "%%collapsebox.warning\n!Warning\nBody.\n/%",
  "collapsebox-danger": "%%collapsebox.danger\n!Danger\nBody.\n/%",
  "collapsebox-nested": "%%collapsebox.default\n! Outer\nOuter body.\n%%collapsebox.default\n! Inner\nInner body.\n/%\n/%",
  "commentbox": "%%commentbox\nThis is just some sample content. Don't even bother reading it.\n/%",
  "commentbox-Caption": "%%commentbox-SampleCommentBox\nThis is just some sample content. Don't even bother reading it.\n/%",
  "commentbox-heading-caption": "%%commentbox\n!A Comment Box\nThis is just some sample content. Don't even bother reading it.\n/%",
  "commentbox-dot-info": "%%commentbox.info\n! Info color\nThis is just some sample content. Don't even bother reading it.\n/%",
  "commentbox-dash-danger": "%%commentbox-danger\n! Danger color\nThis is just some sample content. Don't even bother reading it.\n/%",
  "commentbox-primary": "%%commentbox.primary\nThis is just some sample content. Don't even bother reading it.\n/%",
  "commentbox-success": "%%commentbox.success\nThis is just some sample content. Don't even bother reading it.\n/%",
  "commentbox-warning": "%%commentbox.warning\nThis is just some sample content. Don't even bother reading it.\n/%",
  "columns": "%%columns\nContent for the first column.\n----\nContent for the 2nd column.\n----\nContent for the 3rd column.\n/%",
  "columns-border": "%%columns.border\nContent for the first column.\n----\nContent for the 2nd column.\n----\nContent for the 3rd column.\n/%",
  "columns-hover": "%%columns.border.hover\nContent for the first column.\n----\nContent for the 2nd column.\n----\nContent for the 3rd column.\n/%",
  "columns-raised": "%%columns.raised\nContent for the first column.\n----\nContent for the 2nd column.\n----\nContent for the 3rd column.\n/%",
  "columns-vertical-align": "%%columns.vertical-align.border\nShort.\n----\nA much longer column with several lines of text to show vertical centering.\n----\nShort.\n/%",
  "columns-sm": "%%columns.sm.border\nSidebar-ish column.\n----\nMain column with more content.\n/%",
  "columns-ms": "%%columns.ms.border\nMain column with more content.\n----\nSidebar-ish column.\n/%",
  "columns-sms": "%%columns.sms.border\nContent for the first column.\n----\nContent for the 2nd column.\n----\nContent for the 3rd column.\n/%",
  "columns-bg": "%%columns.border.bg-success\nContent for the first column.\n----\nContent for the 2nd column.\n----\nContent for the 3rd column.\n/%",
  "columns-nested-bg": "%%columns\n%%bg-danger\n1st column\n/%\n----\n%%bg-maroon\n2nd column\n/%\n----\n%%bg-purple\n3rd column\n/%\n/%",
  "columns-legacy-width": "%%columns-300\nSidebar-ish column.\n----\nMain column with more content.\n/%",
  "prettify": "%%prettify\n{{{\npublic class Fibonacci {\n  private int a = 1, b = 1;\n  public int next() { int t = a; a += b; b = t; return a; }\n}\n}}}\n/%",
  "prettify-page-style": "[{SET page-styles='prettify'}]\n{{{\npublic class Fibonacci {\n  private int a = 1, b = 1;\n  public int next() { int t = a; a += b; b = t; return a; }\n}\n}}}",
  "prettify-nonum": "%%prettify-nonum\n{{{\npublic class Fibonacci {\n  private int a = 1, b = 1;\n  public int next() { int t = a; a += b; b = t; return a; }\n}\n}}}\n/%",
  "prettify-nonum-page-style": "[{SET page-styles='prettify-nonum'}]\n{{{\npublic class Fibonacci {\n  private int a = 1, b = 1;\n  public int next() { int t = a; a += b; b = t; return a; }\n}\n}}}",
  "reflection": "%%reflection\n[https://example.com/img/poppy.jpg]\n/%",
  "reflection-30-50": "%%reflection-30-50\n[https://example.com/img/poppy.jpg]\n/%",
  "reflection-imageplugin": "%%reflection-50-70\n[{Image src='poppy.jpg' width='160'}]\n/%",
  "zebra": "%%zebra\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "zebra-table": "%%zebra-table\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "zebra-eee": "%%zebra-eee\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "zebra-pink": "%%zebra-pink\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "zebra-eee-fff": "%%zebra-eee-fff\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "zebra-ffe0e0-ffff80": "%%zebra-ffe0e0-ffff80\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "zebra-fuchsia-6699cc": "%%zebra-fuchsia-6699cc\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "sortable": "%%sortable\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "table-sort": "%%table-sort\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "sortable-zebra-nested": "%%sortable\n%%zebra-table\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%\n/%",
  "table-filter": "%%table-filter\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "table-sort-filter": "%%table-sort-filter-fit-condensed-bordered-hover-striped\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "table-filter-sortable-nested": "%%sortable\n%%table-filter\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%\n/%",
  "table-striped": "%%table-striped\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "table-bordered": "%%table-bordered\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "table-hover": "%%table-hover\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "table-condensed": "%%table-condensed\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "table-fit": "%%table-fit\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "table-noborder": "%%table-noborder\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "table-borderless-css-only": "%%table-borderless\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "table-condensed-fit": "%%table-condensed-fit\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "table-striped-bordered-hover-condensed-fit": "%%table-striped-bordered-hover-condensed-fit\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "table-multiclass-condensed-dot-bordered": "%%table-condensed.table-bordered\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n/%",
  "table-page-style": "[{SET page-styles='table-condensed-fit'}]\n|| Planet || Distance (Mmiles) || Diameter (miles)\n| Mercury | 36 | 3,030\n| Venus | 67 | 7,520\n| Earth | 93 | 7,925\n| Mars | 142 | 4,210\n| Jupiter | 484 | 88,730\n",
  "scrollable": "%%scrollable\n{{{\nline 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10\nline 11\nline 12\nline 13\nline 14\nline 15\nline 16\nline 17\nline 18\nline 19\nline 20\nline 21\nline 22\nline 23\nline 24\nline 25\nline 26\nline 27\nline 28\nline 29\nline 30\n}}}\n/%",
  "scrollable-150": "%%scrollable-150\n{{{\nline 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10\nline 11\nline 12\nline 13\nline 14\nline 15\nline 16\nline 17\nline 18\nline 19\nline 20\nline 21\nline 22\nline 23\nline 24\nline 25\nline 26\nline 27\nline 28\nline 29\nline 30\n}}}\n/%",
  "list-unstyled": "%%list-unstyled\n* List item 1\n* List item 2\n** List item 21\n* List item 3\n/%",
  "list-nostyle": "%%list-nostyle\n* List item 1\n* List item 2\n** List item 21\n* List item 3\n/%",
  "list-hover": "%%list-hover\n* List item 1\n* List item 2\n** List item 21\n* List item 3\n/%",
  "list-group": "%%list-group\n* List item 1\n* List item 2\n** List item 21\n* List item 3\n/%",
  "list-group-hover": "%%list-group-hover\n* List item 1\n* List item 2\n** List item 21\n* List item 3\n/%",
  "label": "%%label Default/%",
  "label-default": "%%label-default Default/%",
  "label-primary": "%%label-primary Primary/%",
  "label-success": "%%label-success Success/%",
  "label-info": "%%label-info Info/%",
  "label-warning": "%%label-warning Warning/%",
  "label-danger": "%%label-danger Danger/%",
  "label-rounded": "%%label-info.rounded 42/%",
  "tip": "%%tip\nLorem ipsum dolor sit amet, consectetuer adipiscing elit.\n/%",
  "tip-MoreInfo": "%%tip-MoreInfo\nHere is some more info about tomatoes.\n/%",
  "tip-inline": "The look can be configured via Skins or %%tip-CSS Cascading Style Sheet/%.",
  "magnify": "%%magnify\n[https://example.com/img/poppy.jpg]\n/%",
  "magnify-imageplugin": "[{Image src='poppy.jpg' class='magnify'}]",
  "dropcaps": "%%dropcaps\nThe practice of using a large letter to mark the start of a text has been around for almost two thousand years.\n/%",
  "add-css": "%%add-css\n.marker { display:block; background: gold; padding:1em; }\n/%\n%%marker\nThis text should be a yellow box.\n/%",
  "add-css-inline": "%%add-css .mark {background:yellow;}/% %%mark Yellow!/%",
  "add-css-remote-page": "%%add-css [Animated Text Color] /%\n%%animatedText Colourful Animated Text /%",
  "add-css-url-attachment": "%%add-css\n.hdr { background-image:url([Main/texture.jpg]); }\n/%",
  "reveal": "%%reveal\n{{{\nif(flag){\n\tint tmp = a;\n\treturn a;\n}\n}}}\n/%",
  "invisibles": "%%invisibles\n{{{\na\tb\nc\n}}}\n/%",
  "wiki-slides": "[{SET page-styles='wiki-slides'}]\n!Slide one\nFirst.\n----\n!Slide two\nSecond.",
  "bg": "%%default\n%%bg [https://example.com/img/poppy.jpg] /%\n%%lead.text-white.center\n__Poppy__\n/%\n/%",
  "bg-imageplugin": "%%default\n%%bg [{Image src='poppy.jpg'}] /%\nText over the image.\n/%",
  "bg-imageplugin-class": "%%default\n[{Image src='poppy.jpg' class='bg'}]\nText over the image.\n/%",
  "bg-cover": "%%default\n%%bg.cover [https://example.com/img/poppy.jpg] /%\nCover.\n/%",
  "bg-contain": "%%default\n%%bg.contain [https://example.com/img/poppy.jpg] /%\nContain.\n/%",
  "bg-fixed": "%%default\n%%bg.fixed [https://example.com/img/poppy.jpg] /%\nFixed.\n/%",
  "bg-dark": "%%default\n%%bg.dark.cover [https://example.com/img/poppy.jpg] /%\nWhite text on dark.\n/%",
  "bg-light": "%%default\n%%bg.light.cover [https://example.com/img/poppy.jpg] /%\nBlack text on light.\n/%",
  "bg-kenburns": "%%default\n%%bg.kenburns [https://example.com/img/poppy.jpg] /%\nAnimated.\n/%",
  "bg-top-left": "%%default\n%%bg.cover.top.left [https://example.com/img/poppy.jpg] /%\nTop left.\n/%",
  "bg-bottom-right": "%%default\n%%bg.bottom.right [https://example.com/img/poppy.jpg] /%\nBottom right.\n/%",
  "bg-clip-text": "%%default\n%%bg.cover.clip-text [https://example.com/img/poppy.jpg] /%\n%%h1 CLIPPED /%\n/%",
  "bg-in-column": "%%columns.border\nFirst.\n----\n%%bg.cover.light [https://example.com/img/poppy.jpg] /%\nSecond.\n/%",
  "caption": "%%caption\n[https://example.com/img/poppy.jpg]\nMore __caption__ content\n/%",
  "caption-imageplugin": "%%caption\n[{Image src='poppy.jpg'}]\nMore __caption__ content\n/%",
  "caption-arrow": "%%caption-arrow [{Image src='bear.jpg' caption='bear'}] /%",
  "caption-arrow-inline": "%%caption-arrow\n[https://example.com/img/poppy.jpg]\nA bear\n/%",
  "caption-overlay": "%%caption-overlay [{Image src='bear.jpg' caption='bear'}] /%",
  "caption-overlay-inline": "%%caption-overlay\n[https://example.com/img/poppy.jpg]\nOVERLAY\n/%",
  "flip": "%%flip\n!Front\nFront face.\n----\n!Back\nBack face.\n/%",
  "flip-h48-w240-info-danger": "%%flip-h48-w240-info-danger\n!Front panel\n----\n!Back panel\n/%",
  "flip-none-none": "%%flip-h48-w240-none-none\n%%(background:red;padding:.5em;)\nFront panel\n/%\n----\n%%(background:yellow;padding:.5em;)\nBack panel\n/%\n/%",
  "flip-success": "%%flip-h100-success\nFront (success)\n----\nBack (default)\n/%",
  "flip-primary-ignored": "%%flip-primary-error\nFront\n----\nBack\n/%",
  "flop": "%%flop\n!Front\nFront face.\n----\n!Back\nBack face.\n/%",
  "flop-h48-w240-info-danger": "%%flop-h48-w240-info-danger\n!Front panel\n----\n!Back panel\n/%",
  "box-default": "%%default\nDefault block.\n/%",
  "box-success": "%%success\nSuccess block.\n/%",
  "box-information": "%%information\nInformation block.\n/%",
  "box-info": "%%info\nInfo block.\n/%",
  "box-warning": "%%warning\nWarning block.\n/%",
  "box-error": "%%error\nError block.\n/%",
  "box-danger": "%%danger\nDanger block.\n/%",
  "box-default-inline": "This is %%default inline default/% text.",
  "box-success-inline": "This is %%success inline success/% text.",
  "box-info-inline": "This is %%info inline info/% text.",
  "box-warning-inline": "This is %%warning inline warning/% text.",
  "box-error-inline": "This is %%error inline error/% text.",
  "text-primary": "%%text-primary primary text/%",
  "text-success": "%%text-success success text/%",
  "text-info": "%%text-info info text/%",
  "text-warning": "%%text-warning warning text/%",
  "text-danger": "%%text-danger danger text/%",
  "text-muted": "%%text-muted muted text/%",
  "text-aqua": "%%text-aqua aqua text/%",
  "text-blue": "%%text-blue blue text/%",
  "text-navy": "%%text-navy navy text/%",
  "text-teal": "%%text-teal teal text/%",
  "text-green": "%%text-green green text/%",
  "text-olive": "%%text-olive olive text/%",
  "text-lime": "%%text-lime lime text/%",
  "text-yellow": "%%text-yellow yellow text/%",
  "text-orange": "%%text-orange orange text/%",
  "text-red": "%%text-red red text/%",
  "text-fuchsia": "%%text-fuchsia fuchsia text/%",
  "text-purple": "%%text-purple purple text/%",
  "text-maroon": "%%text-maroon maroon text/%",
  "text-white": "%%text-white white text/%",
  "text-silver": "%%text-silver silver text/%",
  "text-gray": "%%text-gray gray text/%",
  "text-grey": "%%text-grey grey text/%",
  "text-black": "%%text-black black text/%",
  "text-white-shadow": "%%bg-black\n%%text-white.shadow Shadowed white text/%\n/%",
  "text-black-shadow": "%%text-black.shadow Shadowed black text/%",
  "bg-primary": "%%bg-primary\nbg-primary block\n/%",
  "bg-success": "%%bg-success\nbg-success block\n/%",
  "bg-info": "%%bg-info\nbg-info block\n/%",
  "bg-warning": "%%bg-warning\nbg-warning block\n/%",
  "bg-danger": "%%bg-danger\nbg-danger block\n/%",
  "bg-aqua": "%%bg-aqua\nbg-aqua block\n/%",
  "bg-blue": "%%bg-blue\nbg-blue block\n/%",
  "bg-navy": "%%bg-navy\nbg-navy block\n/%",
  "bg-teal": "%%bg-teal\nbg-teal block\n/%",
  "bg-green": "%%bg-green\nbg-green block\n/%",
  "bg-olive": "%%bg-olive\nbg-olive block\n/%",
  "bg-lime": "%%bg-lime\nbg-lime block\n/%",
  "bg-yellow": "%%bg-yellow\nbg-yellow block\n/%",
  "bg-orange": "%%bg-orange\nbg-orange block\n/%",
  "bg-red": "%%bg-red\nbg-red block\n/%",
  "bg-fuchsia": "%%bg-fuchsia\nbg-fuchsia block\n/%",
  "bg-purple": "%%bg-purple\nbg-purple block\n/%",
  "bg-maroon": "%%bg-maroon\nbg-maroon block\n/%",
  "bg-white": "%%bg-white\nbg-white block\n/%",
  "bg-silver": "%%bg-silver\nbg-silver block\n/%",
  "bg-gray": "%%bg-gray\nbg-gray block\n/%",
  "bg-grey": "%%bg-grey\nbg-grey block\n/%",
  "bg-black": "%%bg-black\nbg-black block\n/%",
  "bg-inline": "Some %%bg-yellow highlighted/% text.",
  "text-left": "%%text-left\nThis is just some sample content. Don't even bother reading it.\n/%",
  "text-right": "%%text-right\nThis is just some sample content. Don't even bother reading it.\n/%",
  "text-center": "%%text-center\nThis is just some sample content. Don't even bother reading it.\n/%",
  "center": "%%center\nThis is just some sample content. Don't even bother reading it.\n/%",
  "text-justify": "%%text-justify\nThis is just some sample content. Don't even bother reading it.\n/%",
  "justify": "%%justify\nThis is just some sample content. Don't even bother reading it.\n/%",
  "text-nowrap": "%%text-nowrap no wrapping here /%",
  "nowrap": "%%nowrap no wrapping here /%",
  "text-lowercase": "%%text-lowercase Lowercase TEXT/%",
  "text-uppercase": "%%text-uppercase Uppercase text/%",
  "text-capitalize": "%%text-capitalize capitalized text/%",
  "text-smallcaps": "%%text-smallcaps Small-caps text/%",
  "lead": "%%lead\nLarger lead text.\n/%",
  "small": "%%small This line is fine print./%",
  "sub": "a%%sub ij/% = a%%sub ji/%",
  "sup": "2%%sup 3/% = 8",
  "strike": "%%strike strikethrough/%",
  "mark": "%%mark marked text/%",
  "ltr": "%%ltr\nleft-to-right text\n/%",
  "rtl": "%%rtl\nright-to-left text\n/%",
  "h1": "%%h1 Looks like h1 /%",
  "h2": "%%h2 Looks like h2 /%",
  "h3": "%%h3 Looks like h3 /%",
  "h4": "%%h4 Looks like h4 /%",
  "h5": "%%h5 Looks like h5 /%",
  "h6": "%%h6 Looks like h6 /%",
  "badge": "Inbox %%badge 24/%",
  "icon-user": "%%icon-user /%",
  "icon-home": "%%icon-home /%",
  "icon-search": "%%icon-search /%",
  "icon-slimbox": "%%icon-slimbox /%",
  "icon-star": "%%icon-star /%",
  "icon-heart": "%%icon-heart /%",
  "icon-paper-clip": "%%icon-paper-clip /%",
  "icon-file-pdf-o": "%%icon-file-pdf-o /%",
  "icon-all": "%%icon-view-menu /% %%icon-help-menu /% %%icon-none /% %%icon-home /% %%icon-search /% %%icon-user /% %%icon-group /% %%icon-users /% %%icon-bookmark /% %%icon-refresh /% %%icon-repeat /% %%icon-undo /% %%icon-picture /% %%icon-tint /% %%icon-plus /% %%icon-external-link /% %%icon-signout /% %%icon-signin /% %%icon-rss /% %%icon-wrench /% %%icon-filter /% %%icon-link /% %%icon-paper-clip /% %%icon-euro /% %%icon-slimbox /% %%icon-expand /% %%icon-columns /% %%icon-leanpub /% %%icon-acl /% %%icon-unlock-alt /% %%icon-file--o /% %%icon-file-o /% %%icon-file-txt-o /% %%icon-file-htm-o /% %%icon-file-html-o /% %%icon-file-xml-o /% %%icon-file-csv-o /% %%icon-file-log-o /% %%icon-file-text-o /% %%icon-pdf /% %%icon-file-pdf-o /% %%icon-doc /% %%icon-file-doc-o /% %%icon-file-docx-o /% %%icon-file-word-o /% %%icon-xls /% %%icon-file-xls-o /% %%icon-file-xlsx-o /% %%icon-file-excel-o /% %%icon-ppt /% %%icon-file-ppt-o /% %%icon-file-pps-o /% %%icon-file-pptx-o /% %%icon-file-powerpoint-o /% %%icon-file-jar-o /% %%icon-file-tar-o /% %%icon-file-archive-o /% %%icon-file-zip-o /% %%icon-file-png-o /% %%icon-file-bmp-o /% %%icon-file-gif-o /% %%icon-file-jpg-o /% %%icon-file-jpeg-o /% %%icon-file-tiff-o /% %%icon-file-image-o /% %%icon-file-photo-o /% %%icon-file-picture-o /% %%icon-file-mp3-o /% %%icon-file-wav-o /% %%icon-file-aif-o /% %%icon-file-wma-o /% %%icon-file-audio-o /% %%icon-file-sound-o /% %%icon-file-mp4-o /% %%icon-file-mpg-o /% %%icon-file-mov-o /% %%icon-file-avi-o /% %%icon-file-swf-o /% %%icon-file-wmv-o /% %%icon-file-movie-o /% %%icon-file-video-o /% %%icon-puzzle-piece /% %%icon-pencil /% %%icon-ellipsis /% %%icon-ellipsis-v /% %%icon-heart /% %%icon-star /% %%icon-star-o /% %%icon-trash-o /% %%icon-align-left /% %%icon-align-center /% %%icon-align-right /% %%icon-align-justify /% %%icon-dedent /% %%icon-indent /% %%icon-list-ul /% %%icon-list-ol /% %%icon-tag /% %%icon-location /% %%icon-map-marker /% %%icon-warning /% %%icon-bullhorn /% %%icon-flash /% %%icon-bolt /% %%icon-info /% %%icon-lightbulb-o /% %%icon-smile /% %%icon-smile-o /% %%icon-frown /% %%icon-frown-o /% %%icon-meh /% %%icon-meh-o /% %%icon-error /% %%icon-bomb /% %%icon-pie-chart /%",
  "under-construction": "%%under-construction /%",
  "hidden": "%%hidden\nhidden content\n/%",
  "hide": "%%hide\nhidden content\n/%",
  "invisible": "%%invisible\ninvisible content\n/%",
  "show": "%%show shown as block/%",
  "hidden-xs": "%%hidden-xs\nhidden on phones\n/%",
  "hidden-print": "%%hidden-print\nnot printed\n/%",
  "pull-right": "%%size-30.pull-right.bg-red\nFloated right, 30% wide.\n/%",
  "pull-left": "%%size-30.pull-left.bg-info\nFloated left.\n/%",
  "center-block": "%%size-50.center-block.bg-silver\nCentered block.\n/%",
  "clearfix": "%%clearfix\nclears floats\n/%",
  "border": "%%border\nBordered block\n/%",
  "hover": "%%hover\nHover background\n/%",
  "raised": "%%raised\nRaised block\n/%",
  "rounded": "%%rounded [https://example.com/img/poppy.jpg] /%",
  "circle": "%%circle [https://example.com/img/poppy.jpg] /%",
  "size-20": "%%size-20.bg-silver\n20% wide\n/%",
  "size-30": "%%size-30.bg-silver\n30% wide\n/%",
  "size-40": "%%size-40.bg-silver\n40% wide\n/%",
  "size-50": "%%size-50.bg-silver\n50% wide\n/%",
  "size-60": "%%size-60.bg-silver\n60% wide\n/%",
  "size-70": "%%size-70.bg-silver\n70% wide\n/%",
  "size-80": "%%size-80.bg-silver\n80% wide\n/%",
  "size-90": "%%size-90.bg-silver\n90% wide\n/%",
  "indent-1": "%%indent-1\nindented 1\n/%",
  "indent-2": "%%indent-2\nindented 2\n/%",
  "indent-3": "%%indent-3\nindented 3\n/%",
  "hr": "%%columns\nAbove\n%%hr /%\nBelow\n----\nSecond column\n/%",
  "page-break": "%%page-break /%",
  "tree": "%%tree\n* List item 1\n* List item 2\n** List item 21\n** List item 22\n* List item 3\n/%",
  "img-light": "%%light [https://example.com/img/poppy.jpg] /%",
  "img-dark": "%%dark [https://example.com/img/poppy.jpg] /%",
  "img-blur": "%%blur [https://example.com/img/poppy.jpg] /%",
  "img-invert": "%%invert [https://example.com/img/poppy.jpg] /%",
  "img-sepia": "%%sepia [https://example.com/img/poppy.jpg] /%",
  "img-blend": "%%blend [https://example.com/img/poppy.jpg] /%",
  "img-blend2": "%%blend2 [https://example.com/img/poppy.jpg] /%",
  "img-grayscale": "%%grayscale [https://example.com/img/poppy.jpg] /%",
  "img-saturate-2": "%%saturate-2 [https://example.com/img/poppy.jpg] /%",
  "img-saturate-8": "%%saturate-8 [https://example.com/img/poppy.jpg] /%",
  "img-hue-rotate-1": "%%hue-rotate-1 [https://example.com/img/poppy.jpg] /%",
  "img-hue-rotate-2": "%%hue-rotate-2 [https://example.com/img/poppy.jpg] /%",
  "img-hue-rotate-3": "%%hue-rotate-3 [https://example.com/img/poppy.jpg] /%",
  "img-brightness": "%%brightness [https://example.com/img/poppy.jpg] /%",
  "img-contrast-2": "%%contrast-2 [https://example.com/img/poppy.jpg] /%",
  "img-contrast-10": "%%contrast-10 [https://example.com/img/poppy.jpg] /%",
  "img-fliph": "%%fliph [https://example.com/img/poppy.jpg] /%",
  "img-flipv": "%%flipv [https://example.com/img/poppy.jpg] /%",
  "img-fliphv": "%%fliphv [https://example.com/img/poppy.jpg] /%",
  "img-kenburns": "%%kenburns [https://example.com/img/poppy.jpg] /%",
  "scrollable-image": "%%scrollable-image\n[https://example.com/img/poppy.jpg]\n/%",
  "scrollable-img": "%%scrollable-img\n[https://example.com/img/poppy.jpg]\n/%",
  "interwiki-raw": "The %%interwiki-raw Raw/% view",
  "interwiki-reader": "The %%interwiki-reader Reader/% view",
  "interwiki-edit": "%%interwiki-edit Edit/%",
  "interwiki-group": "%%interwiki-group Group/%",
  "btn-info-xs": "%%btn.btn-info.btn-xs Button /%",
  "btn-primary": "%%btn.btn-primary Primary /%",
  "btn-link-class": "[Press here|Main|class='btn btn-xs btn-primary']",
  "signature": "%%signature\nJohn Doe, 2026-09-12\n/%",
  "list-inline": "%%list-inline\n* one\n* two\n* three\n/%",
  "dl-horizontal": "%%dl-horizontal\n;Term: Definition one\n;Other: Definition two\n/%",
  "initialism": "%%initialism html/%",
  "tangle": "%%tangle-x 42/%",
  "panel": "%%panel.panel-info\nPanel body\n/%",
  "xflow": "%%xflow\n{{{\nxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n}}}\n/%",
  "inline-css": "%%(letter-spacing:3px;) Hi there! /%",
  "class-plus-css": "%%text-danger(font-weight:bold;) bold danger /%"
}
```
