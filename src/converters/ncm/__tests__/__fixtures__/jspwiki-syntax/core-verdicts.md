<!-- markdownlint-disable-file MD038 -->
<!-- MD038: the inventory documents JSPWiki syntax whose meaning depends on leading or trailing spaces, so the spaces inside these code spans are the content. -->

# JSPWiki core syntax — ngdpbase meaning verdicts

Source: `core-compare.json` (408 inputs, 68 constructs). All 408 rows read; the one truncated `ngdpbase` field (`link-dispatch`, cut at 700 chars) was checked against the full HTML in `core-render.json`.

Conventions:

- Input ids are written as their suffix: `--css` means `style-span--css`; "base" means the input whose id equals the construct name.
- LITERAL / DIFFERENT is used when every input where JSPWiki actually interprets markup fails that way, even if negative controls (inputs JSPWiki also leaves as text) match. PARTIAL means some interpreting inputs match.
- House behaviour is not counted as a difference: single newline → `<br>`, heading id format, `<p>` wrapping, whitespace, `target="_blank"` on external links, red links for missing pages.

## Summary (per construct)

- SAME: 7
- PARTIAL: 29
- LITERAL: 15
- DIFFERENT: 14
- N/A: 3
- Total: 68

## Verdicts

- plain-text — SAME — all three inputs are identical plain text.
- soft-newline — PARTIAL — `--plain` and `--crlf` match (house `<br>`); base shows `''This is a … test.''` with the `''` literal instead of italic.
- paragraph — PARTIAL — paragraph splitting matches; `--leading-blank-lines` shows `!Testi` as text (no heading), `--bold-across` shows `__` as text, `--before-pre` shows `{{{ … }}}` as text.
- whitespace-only-line — DIFFERENT — a space- or tab-only line starts a new paragraph in ngdpbase; JSPWiki treats it as a soft newline in the same paragraph (base, `--tab`).
- bare-text-after-block — DIFFERENT — base and `--later-paragraph` show `!Hello`/`!H` as text; `--list` pulls "Should be normal." into the last `<li>`; `--table` renders an empty row (cell `a` dropped).
- block-without-blank-line — PARTIAL — list after text matches; `--hr` turns `text` into `<h2>` and drops the rule (setext), `--table` drops the `header`/`cell`/`header` cells, `--dl` and `--heading` show `;a:b`/`!H` as text.
- line-start-sensitivity — PARTIAL — base and `--dl` match; ngdpbase ignores the leading space so `--list`, `--hr`, `--table` become a list, a rule and a table (cell `b` dropped) where JSPWiki shows text, `--tab` becomes a `<pre><code>` block, `--pre` shows `{{{x}}}` as text instead of inline code.
- heading-small — LITERAL — `!` is never a heading (base, `--leading-space`, `--link`); `--escaped` also shows the `~`; only the control `--midline` matches.
- heading-medium — LITERAL — `!!` shown as text in both inputs (bold inside `--bold` still renders).
- heading-large — LITERAL — `!!!`/`!!!!` shown as text in all four inputs (links inside still render).
- heading-anchor-ids — LITERAL — no heading is produced at all (base, `--punctuation`), so there are no ids to compare.
- heading-inside-paragraph — LITERAL — `!H` shown as text after `b`.
- bold — PARTIAL — base, `--single-underscore`, `--dunder-identifier`, `--camelcase` (bold part; CamelCase link is config) match; `--empty` `____` becomes `<hr />`, `--triple` becomes bold+italic, `--unclosed` shows `__open` as text, `--escaped` becomes `<sub>` with misnested `<strong>`.
- italic — LITERAL — `''` is never italic (base, `--empty`, `--midword`); `--escaped` also turns `~…~` into `<sub>`; control `--apostrophe` matches.
- bold-italic-nesting — LITERAL — the `__` bold renders but `''` stays as text in all three (base, `--crossed`, `--italic-outer`).
- monospace-tt — LITERAL — `{{ }}` shown as text in all seven inputs (bold/link inside still render in `--markup-inside`, `--link-inside`).
- code-inline — LITERAL — `{{{ }}}` shown as text in all nine, and the content is not protected: `--markup-literal` renders bold and a link, `--html-and-entities` passes raw `<b>` through, `--pipe-in-table` splits the cell and drops `c`.
- code-block — LITERAL — no `<pre>` in any of the eleven; `--single-line-doc-start`, `--html`, `--entity-inside` pass raw HTML through, `--markup-inside` renders an `<h2>`, a list, an emptied table and a link.
- code-escape-closer — LITERAL — `{{{`, `~}}}` and `~{{{` shown as text in all four.
- stray-close-braces — PARTIAL — `--triple`, `--single` match; base keeps both braces (`a}}b`) where JSPWiki loses one (`a}b`, a JSPWiki quirk); `--escaped` shows the `~`.
- list-unordered — PARTIAL — base and `--tab` match; a bullet with no space after it is not a list (`--no-space`, `--camelcase` show `*item`/`*HyperLink`), `--bold-not-emphasis` becomes `<em>bold</em>` instead of a list item.
- list-ordered — DIFFERENT — `#` lines become `<h1>`/`<h2>` headings (base, `--empty-second-level`, `--hashtag`); `--escaped` shows the `~`.
- list-nesting — LITERAL — `*`/`**` with no following space are plain text (base, `--two-levels`, `--empty-second-level`); `--skip-level` puts `*** c` as text inside the first item.
- list-mixed — DIFFERENT — `#`/`##` lines become headings and `**`/`*#` sub-levels stay as text (all seven inputs).
- list-continuation — PARTIAL — space-indented continuation (base) matches; `--no-indent` and `--tab-indent` pull `b` into the list item where JSPWiki ends the list.
- list-termination — PARTIAL — base (one loose list instead of two lists, same items) and `--then-paragraph` match; `--heading` puts `!H` as text inside the item, `--table` drops cell `b`.
- definition-list — LITERAL — `;term:def` shown as text in all eleven interpreting inputs (the link in `--link-term` still renders); controls `--midline`, `--tilde-cannot-escape` match.
- hr — PARTIAL — base, `--long`, `--midline`, `--one`, `--two`, `--then-paragraph` match; `--text-after` shows `----Foo` as text, `--three` (`---`) and `--space-between` (`- - - -`) become rules where JSPWiki shows text, `--escaped` shows the `~`.
- line-break — PARTIAL — base, `--single-backslash`, `--four` match; `--end-of-line` emits two breaks (`<br><br />`, a visible blank line) where JSPWiki has one, `--escaped` shows `~` and still breaks, `--in-pre` breaks inside what should be preformatted text.
- line-break-clear — SAME — `\\\` gives a clearing break (`<br class="wiki-clearfix">`) in both inputs.
- table — DIFFERENT — tables render but the last cell of every row is dropped in all eight inputs (base keeps only `heading`, `Cell 1`, `Cell 3`); `--escaped-pipe` also splits at `~|`, `--styled-cell` shows `%%(…)` as text.
- table-edge — PARTIAL — base (`|a|b|`), `--trailing-header`, `--midline-bar` match; `--triple-bar` (`x`), `--empty-cell` (`b`), `--two-tables` (`b`, `d`) and `--row-classes` (all four rows empty) drop cell content.
- link-dispatch — PARTIAL — page, external, InterWiki and variable parts match; `[#1]` becomes an anchor link and `[1]` a page link instead of footnotes, `[{SET a=b}]` prints "Plugin 'SET' not found".
- link-page — PARTIAL — 12 of 14 match (remaining differences are page existence or `matchEnglishPlurals`); `--many-spaces` and `--across-newline` keep raw spaces/newline in the create-link `href` (`Foo%20%20…bar`, `foo%0Abar`) although `data-target` is normalised.
- link-page-name-cleaning — PARTIAL — targets are not cleaned the JSPWiki way: base links to `?phobous` (JSPWiki `Phobous`), `--slash` to `Foo/Bar` (JSPWiki `FooBar`); the other eight match apart from capitalisation/page existence.
- link-text-literal — SAME — link text stays literal and HTML-escaped in all three.
- link-empty — PARTIAL — `--no-text` matches; base shows `[]` as text, `--text-no-target` becomes a red link to `/edit/` (blank page name), `--space` an empty invisible `<a href="/edit/">`, where JSPWiki gives underlined text (`<u>`).
- link-external — PARTIAL — http/https/mailto, quote-injection and XSS cases match (`--nofollow` is config); `--ftp`, `--news`, `--file` become internal red page links (`/view/ftp%3A…`), `--protocol-relative` is external where JSPWiki makes it a page link.
- link-attributes — PARTIAL — id, rel, title, target and onclick handling match; `--double-quotes` applies `title="x"` which JSPWiki ignores, `--rel-then-target` keeps `rel="Next"` where JSPWiki overwrites it with `noreferrer` (`--class-override` adds `big` rather than replacing — harmless).
- link-interwiki — PARTIAL — base, `--bare`, `--unencoded` match; `--unknown` and `--colon-in-title` become red page links instead of the "No InterWiki reference defined" error, `--relative` (`Edit:`) is a page link, `--image` is a link rather than an inline image.
- link-section — PARTIAL — page#section links match (fragment format aside); `--multiword` shows `!Heading Too` as text, `--same-page` `[#heading]` becomes a link to `#heading` instead of a footnote anchor.
- footnote-ref — DIFFERENT — `[1]`, `[text|1]`, `[-5]` become red links to pages `1`/`-5` instead of footnote references (base, `--named`, `--negative`); controls `--decimal`, `--padded` match.
- footnote-anchor — DIFFERENT — `[#n]` becomes a link pointing at `#n` (brackets dropped) instead of a named footnote target, so refs and anchors never connect (all five).
- link-attachment — N/A — depends on existing attachments; ngdpbase renders every `Page/file.ext` as a red page link (`/edit/Test%2FTestAtt.txt`), and `--image` is never an inline image.
- inline-image — PARTIAL — non-`.png` cases match JSPWiki's shipped `*.png` default (`--site-pattern`, `--jpg`, `--no-text` need JSPWiki's test config); `.png` URLs in base, `--uppercase-ext`, `--attrs-ignored` render as links, not `<img>`.
- image-link — PARTIAL — base and `--page` depend on a `*.jpg` inline pattern (under shipped defaults they match); `--missing-page` (`.png`) shows a text link instead of an image.
- camelcase — N/A — JSPWiki results assume `camelCaseLinks=true` (shipped default is off); ngdpbase never auto-links, which matches the default; `--italic` also shows `''` as text.
- camelcase-escape — SAME — with camelCase off (JSPWiki default) the `~` stays visible, as in ngdpbase (4 rows); `--double-bracket` shows `[HyperLink]` as text.
- bare-url — N/A — JSPWiki links bare URLs only with camelCase on (default off); ngdpbase shows plain text in all 14, matching the default; `--markup-inside` shows `''` as text.
- double-bracket-escape — PARTIAL — base, `--four`, `--plugin` match; `--at-end` shows `[[` (JSPWiki `[`), `--tilde` shows `~` and still creates the link.
- unterminated-bracket — DIFFERENT — ngdpbase keeps the `[` and goes on formatting (base; `--rest-of-page` bolds `c`; `--plugin` adds a validation comment and a paragraph break), where JSPWiki swallows `[` and renders the rest of the page as raw text — ngdpbase is arguably better.
- tilde-escape — DIFFERENT — `~…~` pairs become `<sub>` (base, `--italic`, `--tt`, `--close-bracket`), `--percent` and `--backslashes` still apply the markup, `--list`, `--heading`, `--tilde`, `--tilde-run` show the tilde; only `--other-char` matches.
- tilde-space — LITERAL — `~ ` is shown instead of being removed in all four inputs.
- plugin — PARTIAL — `--then-paragraph` (Counter) matches; every `[{INSERT …}]` form (base, `--insert-short-name`, `--two-on-line`, `--quoted-arg`, `--escaped-quotes`, `--html-output`, `--output-not-wiki`, `--arg-not-wiki`, `--bracket-in-arg`, `--brackets-in-arg`, `--inline-in-text`) renders an empty span because the plugin name is read as `INSERT`, `--brace-in-arg` becomes a red page link; `--short` and `--toc` are "not found" on this instance (N/A).
- plugin-body — DIFFERENT — all ten are `INSERT` forms; eight render an empty span, `--braces` and `--double-brace-end` emit broken half-escaped anchor markup, `--nested` and `--nested-variable` leak `Glob. }}]` as text.
- plugin-error — SAME — a missing plugin shows a "not found" message in both.
- variable — PARTIAL — base, `--encoding`, `--applicationname` resolve; `--unknown` echoes `{$nosuchvar}` instead of "No such variable", `--with-ref` becomes a link to `Other`, `--escaped-value` stays unresolved because `SET` is unsupported.
- metadata-set — DIFFERENT — every `[{SET …}]` (all eight) prints "Plugin 'SET' not found" instead of silently setting an attribute; `--variable-ref`'s second SET becomes a red page link.
- acl — DIFFERENT — `[{ALLOW …}]`/`[{DENY …}]` print "Plugin 'ALLOW'/'DENY' not found" instead of rendering nothing (all four).
- style-span — PARTIAL — class forms base, `--two-spaces`, `--multi-class`, `--nested` match; inline CSS `%%(…)` never works (`--css`, `--after-text`, `--slash-close`, `--nested-parens`, `--class-and-css`), nor `--multiline`, `--non-ascii-class`, `--punct-class`, `--slash-close-then-letter`, `--class-swallows-closer` (all shown as text); `--close-then-letter` closes cleanly where JSPWiki opens a new block and loses `O`.
- style-div — PARTIAL — only `--paragraphs-inside` produces a `<div>` (nested inside a `<p>`); base, `--slash-close`, `--trailing-space` produce an inline `<span>`, `--css` a `<span>` with the style dropped, `--nested` folds the inner block into a span, and `--two-classes`, `--class-css`, `--classes-css`, `--unclosed` show the opener as text.
- style-close-stray — PARTIAL — `--single-percent`, `--slash-percent` match; base and `--digit-after` show `%%` that JSPWiki silently deletes (ngdpbase arguably better).
- style-javascript — LITERAL — the whole `%%(…javascript:…)%%` is shown as text (safe, no style applied) instead of JSPWiki's "Attempt to output javascript!" error (both inputs).
- html-escaping — PARTIAL — `--quotes`, `--comparison` match; raw HTML is interpreted instead of shown (base `<b>` is bold, `--p` an empty paragraph, `--comment` hidden, `--script` emitted as a live `<script>`).
- entities — SAME — all seven entity cases match.
- typography-none — DIFFERENT — `...` becomes `…` (cosmetic); everything else stays plain.
- control-characters — DIFFERENT — the raw U+001D character is passed through instead of JSPWiki's error message (harmless).
- punctuation-literals — SAME — all literal in both.

## Notable defects

Content loss, silent meaning changes and broken HTML, most severe first.

- Tables drop the last cell of every row (unless the row ends with `|`); single-cell rows come out empty.
  - `table` — `|| heading || heading2 \n| Cell 1 | Cell 2 \n| Cell 3 | Cell 4` → `<thead><tr><th>heading</th></tr></thead><tbody><tr><td>Cell 1</td></tr><tr><td>Cell 3</td></tr></tbody>` (`heading2`, `Cell 2`, `Cell 4` lost). Same in `table--no-spaces`, `--no-header`, `--link-with-pipe`, `--escaped-pipe`, `--styled-cell`, `--linebreak-in-cell`.
  - `table-edge--row-classes` — `|1\n|2\n|3\n|4` → `<tr> </tr> <tr> </tr> <tr> </tr> <tr> </tr>` (all content lost); `bare-text-after-block--table` `|a\nbc` → `<tr> </tr>`.
  - `table--mixed-cells` / `block-without-blank-line--table` — `||header|cell\n\n|cell||header` → `<thead> <tr> </tr> </thead>` … `<td>cell</td> <td></td>`.
  - `table-edge--triple-bar` `|||x` → `<thead> <tr> </tr> </thead>`; `table-edge--empty-cell` `|a||b` → `<td>a</td> <td></td>`; `table-edge--two-tables` `|a|b\n\n|c|d` → only `a`, `c`; `list-termination--table` and `line-start-sensitivity--table` `|a|b` → only `a`.
  - `code-inline--pipe-in-table` — `|{{{a|b}}}|c` → `<td>{{{a</td> <td>b}}}</td>` (cell split, `c` lost).
- `#` numbered lists silently become headings (page structure and TOC change).
  - `list-ordered` — `# One\n# Two\n# Three\n## Three.One` → `<h1 id="one">One</h1> <h1 id="two">Two</h1> <h1 id="three">Three</h1> <h2 id="threeone">Three.One</h2>`; also `--hashtag`, `--empty-second-level` (`<h1 id="">#</h1>`) and all `list-mixed` rows.
- Text followed by `----` becomes a setext `<h2>` and the rule is lost.
  - `block-without-blank-line--hr` — `text\n----\nmore` → `<h2 id="text">text</h2> <p>more</p>`.
- `~` is parsed as a subscript delimiter, sometimes with misnested tags.
  - `bold--escaped` / `tilde-escape` — `~__not bold~__` → `<p><sub><strong>not bold</sub></strong></p>` (broken nesting).
  - `tilde-escape--close-bracket` — `~] and ~}` → `<sub>] and </sub>}`; `italic--escaped` `~''not italic~''` → `<sub>''not italic</sub>''`; `tilde-escape--tt` `~{{x~}}` → `<sub>{{x</sub>}}`.
- Tilde escapes are ignored and the markup is applied anyway, with the tilde left visible.
  - `tilde-escape--percent` — `~%%foo test~%%` → `~<span class="foo">test~</span>` (the word `foo` disappears into a class).
  - `tilde-escape--backslashes` — `~\\\` → `~<br class="wiki-clearfix">` (backslashes lost); `line-break--escaped` `1~\\2` → `1~<br>2`.
  - `double-bracket-escape--tilde` — `~[NotALink]` → `~<a … href="/edit/NotALink" class="wiki-link redlink">NotALink</a>`.
- `{{{ }}}` content is not protected: markup and raw HTML inside it are rendered, hiding the code text or leaving tags open.
  - `code-inline--html-and-entities` — `a{{{<b>&amp;</b>}}}` → `<p>a{{{<b>&amp;</b>}}}</p>` (a bold `&`; the code text `<b>&amp;</b>` is hidden).
  - `code-block--single-line-doc-start` — `{{{ <br /> }}}` → `<p>{{{ <br /> }}}</p>` (renders a line break instead of the text).
  - `code-block--html` — `1\n{{{ <b> }}}` → `<p>1<br /> {{{ <b> }}}</p>` (unclosed `<b>`); `code-block--entity-inside` `{{{\n&nbsp; <b>\n}}}` → unclosed `<b>`.
  - `code-block--markup-inside` — `{{{\n----\n* not list\n!not heading\n|not table\n[NotLink]\n}}}` → `<h2 id="">{{{</h2> <ul> <li>not list<br /> !not heading</li> </ul> <table class="table"> <tbody> <tr> </tr> </tbody> </table> <p><a … >NotLink</a><br /> }}}</p>` (`not table` lost).
  - `code-inline--markup-literal` — `a {{{__not bold__ [NotLink] ''x''}}} b` → `a {{{<strong>not bold</strong> <a …>NotLink</a> ''x''}}} b`.
- `[{INSERT …}]` plugin calls render nothing, silently (plugin name read as `INSERT`; the short form at least says "not found").
  - `plugin` — `[{INSERT org.apache.wiki.plugin.SamplePlugin WHERE text=test}]` → `<span data-plugin="INSERT" class="wiki-plugin"></span>`; same for 10 more `plugin--*` rows and 8 of the 10 `plugin-body` rows.
- Plugin bodies containing `[]` produce broken, half-escaped HTML.
  - `plugin-body--braces` — `Test [{INSERT SamplePlugin\n\na[]+b{}\nGlob.\n}]` → `<p>Test &lt;a href="/edit/%7BINSERT%20SamplePlugin%0A%0Aa%5B" class="redlink" style="color: red;" title="Create page: {INSERT SamplePlugin</p> <p>a["&gt;{INSERT SamplePlugin</p> <p>a[</a>+b{}<br /> Glob.<br /> }]</p>` (anchor source shown as text, stray `</a>`); same for `--double-brace-end`.
  - `plugin-body--nested` — `Test [{INSERT SamplePlugin\n\n[{SamplePlugin}]\nGlob.\n}}]` → `Test <span data-plugin="INSERT" class="wiki-plugin"></span><br /> Glob.<br /> }}]` (body leaks as page text); same in `--nested-variable`.
- Plugin/metadata/variable markup becomes a page link.
  - `plugin--brace-in-arg` — `Test [{INSERT SamplePlugin text='}'}]` → `<a href="/edit/%7BINSERT%20SamplePlugin%20text%3D'%7D'%7D" class="redlink" … title="Create page: {INSERT SamplePlugin text=&#39;}&#39;}">{INSERT SamplePlugin text=&#39;}&#39;}</a>`.
  - `metadata-set--variable-ref` — `…[{SET too='{$name}'}]` → `<a href="/edit/%7BSET%20too%3D'%7B%24name%7D'%7D" class="redlink" …>{SET too=&#39;{$name}&#39;}</a>`.
  - `variable--with-ref` — `[{$pagename}|Other]` → `<a href="/edit/Other" class="redlink" …>{$pagename}</a>`.
- `SET` metadata and `ALLOW`/`DENY` ACLs show error text on the page instead of rendering nothing; the attribute/ACL is not applied at render time (whether ACLs are enforced elsewhere cannot be seen from this data).
  - `metadata-set` — `Foobar.[{SET name=foo}]` → `Foobar.<span data-plugin="SET" class="wiki-plugin">Plugin 'SET' not found</span>`; `metadata-set--alias` `[{SET alias='Main'}]` the same.
  - `acl` — `[{ALLOW view Admin}]` → `<span data-plugin="ALLOW" class="wiki-plugin">Plugin 'ALLOW' not found</span>`; `acl--deny` → `Plugin 'DENY' not found`.
- Lists swallow the following unindented line.
  - `bare-text-after-block--list` — `…* Three\nShould be normal.` → `<li>Three<br /> Should be normal.</li>`; `list-continuation--no-indent` `* a\nb` → `<li>a<br /> b</li>`; `list-termination--heading` `* a\n!H` → `<li>a<br /> !H</li>`.
- Other silent element changes.
  - `list-unordered--bold-not-emphasis` — `*bold* text` → `<p><em>bold</em> text</p>` (a list item becomes italic text).
  - `bold--empty` — `____` → `<hr />` (JSPWiki renders nothing).
  - `line-start-sensitivity--tab` — `\t!x` → `<pre><code>!x </code></pre>`; `--list` ` * not a list` → `<ul>`, `--hr` ` ----` → `<hr />` (JSPWiki shows text).
- `%%` blocks: inline style dropped, closer swallowed, block nesting lost, invalid HTML.
  - `style-div--css` — `%%(foo:bar;)\ntest\n%%` → `<p><span>test</span></p>` (style silently dropped).
  - `style-div--two-classes` — `%%foo.bar\ntest\n%%` → `<p>%%foo.bar<br /> test</p>` (opener shown, closing `%%` vanishes); same in `--class-css`, `--classes-css`.
  - `style-div--nested` — `%%outer\n%%inner\nx\n%%\n%%` → `<p><div class="outer"><p><span class="outer inner">x</span></p></div></p>` (inner block lost, `outer` class copied onto it, `<div>`/`<p>` inside `<p>` is invalid HTML).
  - `style-div--paragraphs-inside` — `%%information\nline 1\n\nline 2\n%%` → `<p><div class="information"><p>line 1</p> <p>line 2</p></div></p>` (invalid nesting; browsers split the outer `<p>`).
- Raw HTML is interpreted rather than shown (by design for Markdown; `ngdpbase.filters.security.*` ships disabled per `config/app-default-config.json`), so JSPWiki pages quoting HTML lose that text.
  - `html-escaping--script` — `<script>alert(1)</script>` → `<script>alert(1)</script>` emitted live by the preview endpoint.
  - `html-escaping--comment` — `<!-- hidden -->` → `<!-- hidden -->` (text hidden); `html-escaping--p` `<p>` → `<p><p></p>`; base `<b>Test</b>` → bold.
- Empty and scheme links point at a blank or wrong page.
  - `link-empty--space` — `[ ]` → `<a href="/edit/" class="redlink" style="color: red;" title="Create page: "></a>` (invisible link to a blank page name); `link-empty--text-no-target` `[text|]` → red link to `/edit/`.
  - `link-external--ftp` — `[ftp://ftp.example.org/f.txt]` → `<a … data-link-type="internal" … href="/view/ftp%3A%2F%2Fftp.example.org%2Ff.txt" class="wiki-link redlink">`; same for `--news`, `--file`.
- Footnotes are wired up as ordinary links, so reference and target never connect.
  - `footnote-ref` — `Footnote[1]` → `<a … href="/edit/1" class="wiki-link redlink">1</a>`; `footnote-anchor` `[#2356] Footnote.` → `<a … href="#2356" class="wiki-link anchor-link">#2356</a>` (nothing carries id `2356`).
