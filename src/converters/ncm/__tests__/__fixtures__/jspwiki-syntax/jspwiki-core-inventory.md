<!-- markdownlint-disable-file MD038 -->
<!-- MD038: the inventory documents JSPWiki syntax whose meaning depends on leading or trailing spaces, so the spaces inside these code spans are the content. -->

# JSPWiki core markup inventory (derived from parser code)

Source of truth: Apache JSPWiki `master` — `JSPWikiMarkupParser.java` (cited as `L<n>`), `LinkParser.java` (`LP L<n>`), `MarkupParser.java` (`MP L<n>`), `JSPWikiMarkupParserTest.java` (cited as `T:<method>`), plus helper classes fetched read-only from the same tree where the parser delegates (`LinkParsingOperations`, `TextUtil`, `VariableContent`, `PluginContent`, `DefaultPluginManager`, `DefaultAclManager`). `TextFormattingRules.txt` is secondary; where it disagrees with the code, the code is reported.

## Conventions

- Inputs are shown as JSON strings (`\n` = newline, `\r` = CR, `\\` = one backslash). Every input is also in the Test corpus at the end, keyed by the same id.
- "Renders" is the `XHTMLRenderer` output (JDOM raw format, empty elements collapsed like `<p />`, `<td />`). Page name is `testpage` as in the test suite. `(derived)` marks results traced by hand through the code with no test asserting them; everything else cites a test.
- Two configurations matter:
  - Test suite (`jspwiki-custom.properties`): `camelCaseLinks=true`, `useOutlinkImage=false`, inline image patterns `*.jpg`, `*.png`, `http://images.com/*`, `matchEnglishPlurals=true`, `allowHTML=false`.
  - Shipped defaults (`jspwiki.properties` / `Engine.DEFAULT_INLINEPATTERN`): `camelCaseLinks=false`, `useOutlinkImage=true` (external links get a trailing `<img class="outlink" src=".../images/out.png" alt="" />`, L714-727), inline images `*.png` only, `allowHTML=false`, `useAttachmentImage=true`, `useRelNofollow=false`.
- Page existence changes link output (`wikipage` vs `createpage`); entries say which case is shown.

## How Apache's own JSPWiki→Markdown migration works (applies to every entry)

- `WikiSyntaxConverter` renders each page with `VAR_WYSIWYG_EDITOR_MODE=true`, access rules off and plugins disabled, through `JSPWikiToMarkdownMarkupParser` (a subclass that only post-processes: any plugin, or any text node that starts with `[{` and ends with `}]`, gets `()` appended so it becomes the Markdown-side plugin syntax `[{...}]()`). The HTML is then turned back into text by `HtmlStringToWikiTranslator` with `MarkdownSyntaxDecorator` (`jspwiki-markdown/.../htmltowiki/syntax/markdown/*`).
- WYSIWYG mode side effects inside the JSPWiki parser: tilde escapes keep their `~` (L1590-1601, L452-455), `[[` keeps both brackets (L1353-1355), plugins are echoed as source instead of executed (except `Image|FormOpen|FormClose|FormInput|FormTextarea|FormSelect`), `[{SET}]`/`[{ALLOW}]`/`[{$var}]` are echoed as text, InterWiki links are not resolved (href `Wiki:Page`, L931-932), and heading `#` hashlinks are not emitted (L1869).
- Lossy behaviour to know about: outside `<pre>`, text nodes lose every `\r`/`\n` (`TextElementDecorator`), so JSPWiki soft line breaks disappear and the words on either side are glued together (see the upstream test `testBoldAndItalic`: `hier\nmal` → `hiermal`). Outlink icons (`class="outlink"`) and attachment info links (`PageInfo.jsp`) are dropped. HTML that JSPWiki escaped (e.g. `&lt;b&gt;`) comes back as literal `<b>` text in the Markdown source (decoded text node printed raw) — likely, not asserted by an upstream test.

## Tokenizer facts every construct depends on

- The parser is a single-pass character state machine (`fillBuffer` L1611-1696, `parseToken` L1732-1866). "Line start" means `m_newLine == true`: only `\r` and `\n` return IGNORE, so any other character — including a space or a `~ ` escape — ends line-start state (L1678-1691).
- Column-0-only triggers: `!` heading (L1807), `*`/`#` list (L1831-1843), `;` definition (L1813), `----` rule (L1801), `|` table start (L1845, L1549), `{{{` block `<pre>` (L1793-1794 passes `m_newLine`). `%%` is not column-sensitive (block vs inline is decided by what follows on the same line).
- A blank line (a `\n` while still at line start) is the only paragraph separator (L1750-1774). Paragraph `<p>` elements are only created at blank lines, plus one retroactive wrap of the leading content by `paragraphify` (L1904-1943) — and only if the page contains at least one `<p>`.

## Constructs

- __Plain text (no paragraph markup when there is no blank line)__ — id `plain-text`
  - Input `plain-text`: `"Hello!"`
  - Renders: Plain text, no `<p>`: `Hello!` (T:testExtraExclamation). `paragraphify` (L1904-1943) only wraps content when some `<p>` already exists (L1907). Text is HTML-escaped by `flushPlainText` (L425-426) via `TextUtil.escapeHTMLEntities`.
  - Markdown migration: Printed as-is.
  - Edge cases / variants:
    - `plain-text--two-words`: `"Hello world"` — Same: `Hello world` (derived).
    - `plain-text--exclamation-midline`: `"Wow! Really!"` — `!` is only a heading at line start (L1807-1811): literal (derived).
- __Single newline inside text__ — id `soft-newline`
  - Input `soft-newline`: `"''This is a\ntest.''"`
  - Renders: The newline is kept as a literal `\n` in the text; no `<br>`: `<i>This is a\ntest.</i>` (T:testItalicAcrossLinebreak; L1775-1778).
  - Markdown migration: The `\n` is stripped by `TextElementDecorator`, so `a\nb` becomes `ab` (words glued) — upstream `testBoldAndItalic` shows this.
  - Edge cases / variants:
    - `soft-newline--plain`: `"Line one\nLine two"` — `Line one\nLine two`, no `<p>` (derived).
    - `soft-newline--crlf`: `"Line one\r\nLine two"` — `\r` is ignored everywhere (L1736-1738): same as LF (derived).
- __Paragraphs (blank line)__ — id `paragraph`
  - Input `paragraph`: `"1\n\n2\n\n3"`
  - Renders: `<p>1\n</p><p>2\n</p>\n<p>3</p>` (T:testParagraph). At a blank line `startBlockLevel()` (L1207-1221) closes the open `<p>` (adding a cosmetic `\n`), then a new `<p>` is opened unless the next line starts with `{{{`, `----`, `%%` or one of `*#!;` (L1754-1761). The first paragraph is wrapped afterwards by `paragraphify`. Unclosed `__`/`''` are closed at the break and re-opened in the next paragraph (L1217-1218, L1764-1773).
  - Markdown migration: `<p>` → blank-line-separated block (`MarkdownPDecorator` prints a line separator before and after; empty `<p>` skipped).
  - Edge cases / variants:
    - `paragraph--links`: `"[WikiEtiquette]\r\n\r\n[Search]"` — `<p><a class="wikipage" ...>WikiEtiquette</a>\n</p><p><a ...>Search</a></p>` with both pages existing (T:testParagraph2).
    - `paragraph--leading-blank-lines`: `"\r\n\r\n!Testi\r\n\r\nFoo."` — Leading blank lines emit an empty `<p />`: `<p />\n<h4 id="section-testpage-Testi">Testi<a class="hashlink" href="#section-testpage-Testi">#</a></h4>\n<p>Foo.</p>` (T:testParagraph3).
    - `paragraph--three-newlines`: `"a\n\n\nb"` — Each extra blank line yields an empty paragraph: `<p>a\n</p><p />\n<p>b</p>` (derived).
    - `paragraph--trailing-blank`: `"text\n\n"` — Trailing blank line leaves an empty `<p />`: `<p>text\n</p><p />` (derived; same shape as `</table><p />` in T:testTable1).
    - `paragraph--bold-across`: `"__This is a\n\ntest.__"` — Bold is closed and restarted: `<p><b>This is a\n</b></p><p><b>test.</b></p>` (T:testBoldAcrossParagraph).
    - `paragraph--crlf`: `"a\r\n\r\nb"` — `<p>a\n</p><p>b</p>` (derived; `\r` ignored).
    - `paragraph--before-pre`: `"a\n\n{{{\nb\n}}}"` — No `<p>` is ever created (next line starts with `{{{`), so nothing is wrapped: `a\n<pre>\nb\n</pre>` (derived).
- __Whitespace-only line is NOT a blank line__ — id `whitespace-only-line`
  - Input `whitespace-only-line`: `"a\n   \nb"`
  - Renders: No paragraph break: `a\n   \nb` (derived). A space is a CHARACTER token that clears `m_newLine` (L1683-1686), so the following `\n` is treated as a soft newline (L1775-1778), never as a paragraph change.
  - Markdown migration: Text newlines stripped → `a   b` (collapsed by the whitespace trimmer).
  - Edge cases / variants:
    - `whitespace-only-line--tab`: `"a\n\t\nb"` — Same with a tab (derived).
- __Text following a block element is not wrapped in `<p>`__ — id `bare-text-after-block`
  - Input `bare-text-after-block`: `"!Hello\nThis is a test"`
  - Renders: `<h4 id="section-testpage-Hello">Hello<a class="hashlink" href="#section-testpage-Hello">#</a></h4>\nThis is a test` (T:testHeading1). `paragraphify` only wraps content before the first block element; later loose text stays bare unless a blank line precedes it.
  - Markdown migration: Heading then text on the next line.
  - Edge cases / variants:
    - `bare-text-after-block--list`: `"A list:\n* One\n continuing.\n* Two\n* Three\nShould be normal."` — `A list:\n<ul><li>One\n continuing.\n</li><li>Two\n</li><li>Three\n</li></ul>Should be normal.` (T:testMultilineList2).
    - `bare-text-after-block--table`: `"|a\nbc"` — `<table class="wikitable" border="1"><tr class="odd"><td>a</td></tr>\n</table>bc` (T:testTable4).
    - `bare-text-after-block--later-paragraph`: `"!H\ntext\n\nmore"` — `<h4 ...>H<a class="hashlink" ...>#</a></h4>\ntext\n<p>more</p>` — `text` stays bare even though the page has a `<p>` (derived).
- __Block constructs need no preceding blank line__ — id `block-without-blank-line`
  - Input `block-without-blank-line`: `"text\n* item"`
  - Renders: `text\n<ul><li>item</li></ul>` (derived; cf. T:testList1 `A list:\n<ul>...`). Lists, rules, tables, definitions, headings and `{{{` blocks all start on any line start.
  - Markdown migration: Text and list on adjacent lines (the Markdown list decorator emits its own leading newline).
  - Edge cases / variants:
    - `block-without-blank-line--hr`: `"text\n----\nmore"` — `text\n<hr />\nmore` (derived).
    - `block-without-blank-line--table`: `"Testtable\n||header|cell\n\n|cell||header"` — `<p>Testtable\n</p><table class="wikitable" border="1"><tr class="odd"><th>header</th><td>cell</td></tr>\n</table><p />\n<table class="wikitable" border="1"><tr class="odd"><td>cell</td><th>header</th></tr></table>` (T:testTable5). `|` is not in the no-`<p>` list at L1757-1760, so a blank line before a table emits an empty `<p />`.
    - `block-without-blank-line--dl`: `"text\n;a:b"` — `text\n<dl><dt>a</dt><dd>b</dd></dl>` (derived).
    - `block-without-blank-line--heading`: `"text\n!H"` — `text\n<h4 ...>H...</h4>` (derived; no `<p>` is open so no nesting — contrast `heading-inside-paragraph`).
- __Leading whitespace disables every line-start construct__ — id `line-start-sensitivity`
  - Input `line-start-sensitivity`: `" !not a heading"`
  - Renders: Literal ` !not a heading` (derived). Indentation has no meaning of its own (no indented code blocks); its only role is list-item continuation (L1656).
  - Markdown migration: Printed as text.
  - Edge cases / variants:
    - `line-start-sensitivity--list`: `" * not a list"` — Literal (derived).
    - `line-start-sensitivity--hr`: `" ----"` — Literal ` ----` (derived).
    - `line-start-sensitivity--table`: `" |a|b"` — Literal: `|` mid-line outside a table returns null (L1544-1546) (derived).
    - `line-start-sensitivity--dl`: `" ;a:b"` — Literal (derived).
    - `line-start-sensitivity--pre`: `" {{{x}}}"` — Becomes the INLINE form: ` <span class="inline-code">x</span>` (derived; `isBlock = m_newLine`, L1794).
    - `line-start-sensitivity--tab`: `"\t!x"` — Literal (derived).
- __Heading `!` (small)__ — id `heading-small`
  - Input `heading-small`: `"!Hello\nThis is a test"`
  - Renders: `<h4 id="section-testpage-Hello">Hello<a class="hashlink" href="#section-testpage-Hello">#</a></h4>\nThis is a test` (T:testHeading1). One `!` → `<h4>` (L1164-1167, L669-671). The heading runs to end of line (`closeHeadings` at `\n`, L1743, L1868-1879); the rest of the line is parsed as normal inline markup. Note the inverted scale: fewer `!` = smaller.
  - Markdown migration: `<h4>` → `#### Hello`.
  - Edge cases / variants:
    - `heading-small--leading-space`: `"! Spaced"` — Leading space is kept in the element text (` Spaced`) but trimmed for the id (`makeSectionTitle` L640): id `section-testpage-Spaced` (derived).
    - `heading-small--link`: `"![Hello|http://www.google.com/?p=a&c=d]"` — `<h4 id="section-testpage-Hello"><a class="external" href="http://www.google.com/?p=a&amp;c=d">Hello</a><a class="hashlink" href="#section-testpage-Hello">#</a></h4>` (T:testHeadingHyperlinks3).
    - `heading-small--midline`: `"Hello!"` — Not a heading (T:testExtraExclamation).
    - `heading-small--escaped`: `"~!not heading"` — Tilde escape: literal `!not heading` (derived; L1596-1603).
- __Heading `!!` (medium)__ — id `heading-medium`
  - Input `heading-medium`: `"!!Hello, testing 1, 2, 3"`
  - Renders: `<h3 id="section-testpage-HelloTesting123">Hello, testing 1, 2, 3<a class="hashlink" href="#section-testpage-HelloTesting123">#</a></h3>` (T:testHeading2; L1159-1163).
  - Markdown migration: `<h3>` → `### ...`.
  - Edge cases / variants:
    - `heading-medium--bold`: `"!!__Bold__ title"` — `<h3 id="section-testpage-BoldTitle"><b>Bold</b> title...</h3>` — id built from the plain text of the parsed title (L639-652) (derived).
- __Heading `!!!` (large)__ — id `heading-large`
  - Input `heading-large`: `"!!!Hello there, how are you doing?"`
  - Renders: `<h2 id="section-testpage-HelloThereHowAreYouDoing">Hello there, how are you doing?<a class="hashlink" href="#section-testpage-HelloThereHowAreYouDoing">#</a></h2>` (T:testHeading3; L1154-1158).
  - Markdown migration: `<h2>` → `## ...`.
  - Edge cases / variants:
    - `heading-large--link`: `"!!![Hello]"` — `<h2 id="section-testpage-Hello"><a class="createpage" href="/test/Edit.jsp?page=Hello" title="Create &quot;Hello&quot;">Hello</a><a class="hashlink" href="#section-testpage-Hello">#</a></h2>` (T:testHeadingHyperlinks).
    - `heading-large--external-link`: `"!!![Hello|http://www.google.com/]"` — `<h2 id="section-testpage-Hello"><a class="external" href="http://www.google.com/">Hello</a>...</h2>` (T:testHeadingHyperlinks2).
    - `heading-large--four-bangs`: `"!!!!Four"` — Only three `!` are consumed; the fourth is text: `<h2>` whose text is `!Four` (derived; L1154-1158). There is no `<h1>` and no level beyond `!!!`.
- __Heading ids and duplicate headings__ — id `heading-anchor-ids`
  - Input `heading-anchor-ids`: `"!Dup\n!Dup"`
  - Renders: Ids are `section-` + encoded page name + `-` + `wikifyLink(title)` (legacy clean: only letters, digits, `._`; word starts capitalised), with `%` and `/` replaced by `_` (L620-637). Repeats get `-2`, `-3`… : second id `section-testpage-Dup-2` (derived; L624-630). Non-ASCII is percent-encoded then `%`→`_` (see T:testHyperlinksNamed4: `Zoltán` → `Zolt_E1n`).
  - Markdown migration: Ids and hashlinks are lost (not emitted in WYSIWYG mode).
  - Edge cases / variants:
    - `heading-anchor-ids--punctuation`: `"!!What's new? (2024)"` — Id `section-testpage-WhatSNew2024` (derived: `'`, `?`, space, parens are dropped and the next letter capitalised).
- __Heading directly after paragraph text nests inside `<p>` (quirk)__ — id `heading-inside-paragraph`
  - Input `heading-inside-paragraph`: `"a\n\nb\n!H"`
  - Renders: `<p>a\n</p><p>b\n<h4 id="section-testpage-H">H<a class="hashlink" href="#section-testpage-H">#</a></h4></p>` (derived). `handleHeading` (L1150-1176) never calls `startBlockLevel()`, so an open `<p>` is not closed; lists, rules, tables, `;` and `{{{` all do call it. Without a preceding blank line there is no open `<p>` and no nesting (see `block-without-blank-line--heading`).
  - Markdown migration: Paragraph text followed by `#### H` inside the same paragraph block.
- __Bold `__text__`__ — id `bold`
  - Input `bold`: `"__This is a\ntest.__"`
  - Renders: `<b>This is a\ntest.</b>` (T:testBoldAcrossLinebreak). Each `__` toggles `<b>` (L1033-1048); there is no pairing check, no word-boundary rule, and no `**` bold. Bold may span lines; it is force-closed by any block start and re-opened after a paragraph break (L1207-1221, L1769-1773).
  - Markdown migration: `<b>` → `**text**` (`MarkdownPlainTextBoldDecorator`).
  - Edge cases / variants:
    - `bold--empty`: `"____"` — `<b></b>` (T:testEmptyBold).
    - `bold--single-underscore`: `"snake_case_name"` — Single `_` is literal (L1043-1045) (derived).
    - `bold--dunder-identifier`: `"call __init__ now"` — `call <b>init</b> now` — Python-style dunders become bold (derived).
    - `bold--triple`: `"___x___"` — `<b>_x</b>_` (derived: `__` toggles, the odd `_` is text).
    - `bold--unclosed`: `"__open"` — `<b>open</b>` — never closed explicitly, serialised closed (derived).
    - `bold--camelcase`: `"__BoldHyperLink__"` — With page existing and camelCase on: `<b><a class="wikipage" href="/test/Wiki.jsp?page=BoldHyperLink">BoldHyperLink</a></b>` (T:testCCLinkBold).
    - `bold--escaped`: `"~__not bold~__"` — `__not bold__` (derived; `~_` escapes the whole run of `_`, L1602-1603).
- __Italic `''text''`__ — id `italic`
  - Input `italic`: `"''italic''"`
  - Renders: `<i>italic</i>` (derived; cf. T:testCCLinkItalic). Two apostrophes toggle `<i>` (L1054-1070). A single `'` is literal. No `*`/`/` emphasis exists.
  - Markdown migration: `<i>` → `_text_`.
  - Edge cases / variants:
    - `italic--empty`: `"''''"` — `<i></i>` (T:testEmptyItalic).
    - `italic--apostrophe`: `"don't"` — Literal (derived).
    - `italic--midword`: `"it''s"` — `it<i>s</i>` — no word-boundary rule (derived).
    - `italic--escaped`: `"~''not italic~''"` — `''not italic''` (derived).
- __Bold/italic nesting and crossing__ — id `bold-italic-nesting`
  - Input `bold-italic-nesting`: `"__This ''is'' a test.__"`
  - Renders: `<b>This <i>is</i> a test.</b>` (T:testBoldItalic). Closing is `popElement` (L529-548): it closes everything up to the nearest matching element, but the other flag stays set.
  - Markdown migration: `**This _is_ a test.**`.
  - Edge cases / variants:
    - `bold-italic-nesting--crossed`: `"__a ''b__ c''"` — `<b>a <i>b</i></b> c'` (derived): closing `__` also closes the inner `<i>`; the later `''` finds no `<i>`, `popElement` returns null, and one apostrophe is output while the other is swallowed.
    - `bold-italic-nesting--italic-outer`: `"''a __b__ c''"` — `<i>a <b>b</b> c</i>` (derived).
- __Monospace `{{text}}`__ — id `monospace-tt`
  - Input `monospace-tt`: `"1{{2345}}6"`
  - Renders: `1<tt>2345</tt>6` (T:testTT; L1087-1088, L1115-1118). Content IS parsed as wiki markup (links, bold work) — unlike `{{{`. Can span lines. Force-closed at block starts and NOT re-opened after a paragraph break (only `<i>`/`<b>` are restarted, L1217-1218).
  - Markdown migration: `<tt>` → `` `text` `` (single backticks, `MarkdownCodeDecorator`).
  - Edge cases / variants:
    - `monospace-tt--across-lines`: `"1{{\n2345\n}}6"` — `1<tt>\n2345\n</tt>6` (T:testTTAcrossLines).
    - `monospace-tt--link-inside`: `"1{{\n2345\n[a link]\n}}6"` — With page ALink: `1<tt>\n2345\n<a class="wikipage" href="/test/Wiki.jsp?page=ALink">a link</a>\n</tt>6` (T:testTTLinks).
    - `monospace-tt--markup-inside`: `"{{__b__}}"` — `<tt><b>b</b></tt>` (derived).
    - `monospace-tt--unclosed`: `"{{open"` — `<tt>open</tt>` (derived).
    - `monospace-tt--across-paragraph`: `"{{a\n\nb}}"` — `<p><tt>a\n</tt></p><p>b}</p>` (derived): the break closes `<tt>`, then the orphan `}}` loses a brace (see `stray-close-braces`).
    - `monospace-tt--four-braces`: `"a {{{{x}}}}"` — `{{{` wins over `{{` (L1074-1086): `a <span class="inline-code">{x</span>}` (derived).
- __Inline preformatted `{{{text}}}` (not at line start)__ — id `code-inline`
  - Input `code-inline`: `"1{{{2345}}}6"`
  - Renders: `1<span class="inline-code">2345</span>6` (T:testPre). When `{{{` is not at line start (`m_newLine` false) it opens `<span class="inline-code">` (L1085). Inside, the parser is in escaping mode (L1623-1653): no wiki markup, no CamelCase, `<`, `>`, `&` escaped, `\r` dropped, newlines kept; only `}}}` (or `~}}}`) ends it. Escaping mode ignores `allowHTML`.
  - Markdown migration: `span.inline-code` → ` ``text`` ` (DOUBLE backticks, `MarkdownPlainTextMonospaceDecorator` via `monospace=true` for class `inline-code`).
  - Edge cases / variants:
    - `code-inline--after-text`: `"foo\n\nbar{{{2345}}}6"` — `<p>foo\n</p><p>bar<span class="inline-code">2345</span>6</p>` (T:testPre3) — `{{{` immediately after text on the same line is always inline.
    - `code-inline--not-nested`: `"1 {{{ {{{ 2345 }}} }}} 6"` — No nesting; first `}}}` closes, the second is literal: `1 <span class="inline-code"> {{{ 2345 </span> }}} 6` (T:testPre2).
    - `code-inline--markup-literal`: `"a {{{__not bold__ [NotLink] ''x''}}} b"` — `a <span class="inline-code">__not bold__ [NotLink] ''x''</span> b` (derived).
    - `code-inline--html-and-entities`: `"a{{{<b>&amp;</b>}}}"` — `a<span class="inline-code">&lt;b&gt;&amp;amp;&lt;/b&gt;</span>` — entities are NOT honoured inside, `&` is always escaped (derived; L1630-1635).
    - `code-inline--tilde-inside`: `"1{{{ ~ }}}6"` — A lone `~` is literal: `1<span class="inline-code"> ~ </span>6` (T:testPreEscape5).
    - `code-inline--multiline`: `"x {{{\ncode\n}}} y"` — Newlines kept inside the span: `x <span class="inline-code">\ncode\n</span> y` (derived).
    - `code-inline--in-list`: `"* {{{x}}}"` — Inline (the bullet already cleared line-start): `<ul><li><span class="inline-code">x</span></li></ul>` (derived).
    - `code-inline--pipe-in-table`: `"|{{{a|b}}}|c"` — `|` inside is literal: one cell with the span `a|b`, then a cell `c` (derived).
- __Preformatted block `{{{ ... }}}` at line start__ — id `code-block`
  - Input `code-block`: `"1\r\n{{{\r\nZippadii\r\n}}}"`
  - Renders: `1\n<pre>\nZippadii\n</pre>` (T:testPreWithLines). At line start `{{{` calls `startBlockLevel()` and opens `<pre>` (L1080-1082). The newline right after `{{{` is kept. A blank line before `{{{` does not open a `<p>` (L1757). Same escaping rules as `code-inline`.
  - Markdown migration: `<pre>` → a line with ` `` ` + content + ` `` ` (double backticks with preserved newlines, NOT a fenced block): upstream `testPre` shows `\n``hallo``\n`.
  - Edge cases / variants:
    - `code-block--single-line-doc-start`: `"{{{ <br /> }}}"` — At document start this is the block form: `<pre> &lt;br /&gt; </pre>` — also with `allowHTML=true` (T:testHTMLWhenAllowedPre).
    - `code-block--html`: `"1\n{{{ <b> }}}"` — `1\n<pre> &lt;b&gt; </pre>` (T:testHTMLInPre).
    - `code-block--camelcase`: `"1\n{{{ CamelCase }}}"` — `1\n<pre> CamelCase </pre>` — no auto-link (T:testCamelCaseInPre; L435 checks `!m_isEscaping`).
    - `code-block--double-brace-inside`: `"{{{\ncode.}}\n"` — `<pre>\ncode.}}\n</pre>` (T:testBrokenPageTextShort).
    - `code-block--single-brace-inside`: `"{{{\ncode.}\n"` — `<pre>\ncode.}\n</pre>` (T:testBrokenPageTextShort2).
    - `code-block--unclosed`: `"{{{\nno end"` — Runs to end of page: `<pre>\nno end</pre>` (derived).
    - `code-block--text-after-closer`: `"{{{\nx\n}}} tail"` — `<pre>\nx\n</pre> tail` (derived).
    - `code-block--markup-inside`: `"{{{\n----\n* not list\n!not heading\n|not table\n[NotLink]\n}}}"` — Everything literal inside `<pre>` (derived).
    - `code-block--entity-inside`: `"{{{\n&nbsp; <b>\n}}}"` — `<pre>\n&amp;nbsp; &lt;b&gt;\n</pre>` (derived).
    - `code-block--four-braces-doc-start`: `"{{{{x}}}}"` — `<pre>{x</pre>}` (derived).
- __Escaping inside `{{{ }}}` with `~`__ — id `code-escape-closer`
  - Input `code-escape-closer`: `"1{{{{{{2345~}}}}}}6"`
  - Renders: `1<span class="inline-code">{{{2345}}}</span>6` (T:testPreEscape2). In escaping mode `~` followed by 3+ `}` emits a literal `}}}` and pushes the remaining braces back (L1636-1647); `~` followed by fewer than 3 `}` is a literal `~`.
  - Markdown migration: Content carried into the double-backtick span.
  - Edge cases / variants:
    - `code-escape-closer--spaced`: `"1 {{{ {{{ 2345 ~}}} }}} 6"` — `1 <span class="inline-code"> {{{ 2345 }}} </span> 6` (T:testPreEscape3).
    - `code-escape-closer--two-braces`: `"1{{{ {{{2345~}} }}}6"` — `1<span class="inline-code"> {{{2345~}} </span>6` (T:testPreEscape4).
    - `code-escape-closer--escaped-opener`: `"1~{{{2345}}}6"` — Outside, `~{` escapes the opener; the unmatched `}}}` is then literal: `1{{{2345}}}6` (T:testPreEscape; L1112).
- __Unmatched `}}` and `}}}` outside code__ — id `stray-close-braces`
  - Input `stray-close-braces`: `"a}}b"`
  - Renders: `a}b` — one brace is lost (derived): `handleClosebrace` consumes both `}`, returns the result of `popElement("tt")` which is null when no `<tt>` is open (L1115-1118), so only the first `}` is written back as a character.
  - Markdown migration: Text.
  - Edge cases / variants:
    - `stray-close-braces--triple`: `"a}}}b"` — `a}}}b` — an unmatched `}}}` is re-emitted as text (L1112) (derived).
    - `stray-close-braces--single`: `"a}b"` — Literal (derived).
    - `stray-close-braces--escaped`: `"a~}}b"` — `a}}b` (derived; `~}` escapes the run).
- __Bulleted list `*`__ — id `list-unordered`
  - Input `list-unordered`: `"A list:\n* One\n* Two\n* Three\n"`
  - Renders: `A list:\n<ul><li>One\n</li><li>Two\n</li><li>Three\n</li></ul>` (T:testList1). `*` at line start → `handleGeneralList` (L1236-1324). Only spaces after the bullets are eaten (`readWhile(" ")`, L1318); the space is optional. The line's trailing `\n` stays inside the `<li>`.
  - Markdown migration: `* item` lines (`MarkdownUlDecorator`/`MarkdownLiDecorator`), preceded by a newline.
  - Edge cases / variants:
    - `list-unordered--no-space`: `"*item"` — `<ul><li>item</li></ul>` (derived).
    - `list-unordered--tab`: `"*\ttab"` — Tab is not eaten: `<ul><li>\ttab</li></ul>` (derived).
    - `list-unordered--camelcase`: `"*HyperLink"` — `<ul><li><a class="wikipage" href="/test/Wiki.jsp?page=HyperLink">HyperLink</a></li></ul>` (T:testCCLinkInList).
    - `list-unordered--bold-not-emphasis`: `"*bold* text"` — No `*emphasis*`: a list item whose text is `bold* text` (derived).
- __Numbered list `#`__ — id `list-ordered`
  - Input `list-ordered`: `"# One\n# Two\n# Three\n## Three.One"`
  - Renders: `<ol><li>One\n</li><li>Two\n</li><li>Three\n<ol><li>Three.One</li></ol></li></ol>` (derived; same machinery as `*`). There is no start-number syntax.
  - Markdown migration: `1. item` for every item (`MarkdownOlDecorator`), nested levels indented 4 spaces.
  - Edge cases / variants:
    - `list-ordered--empty-second-level`: `"A\n\n##\n\nB"` — `<p>A\n</p><ol><li><ol><li>\n</li></ol></li></ol><p>B</p>` (T:testEmptySecondLevelList2).
    - `list-ordered--hashtag`: `"#hashtag"` — Any `#` at line start is a list: `<ol><li>hashtag</li></ol>` (derived).
    - `list-ordered--escaped`: `"~#1 is not a list"` — `#1 is not a list` (derived).
- __Nested lists by repeating the bullet__ — id `list-nesting`
  - Input `list-nesting`: `"*Item A\n**Numbered 1\n**Numbered 2\n***Numbered3\n*Item B\n"`
  - Renders: `<ul><li>Item A<ul><li>Numbered 1</li><li>Numbered 2<ul><li>Numbered3</li></ul></li></ul></li><li>Item B</li></ul>` with newlines removed (T:testNestedList2). Deeper levels nest inside the current `<li>` (L1259-1265); shallower levels pop (L1266-1275).
  - Markdown migration: Nested items indented by 4 spaces per level.
  - Edge cases / variants:
    - `list-nesting--two-levels`: `"*Item A\n**Numbered 1\n**Numbered 2\n*Item B\n"` — (T:testNestedList).
    - `list-nesting--empty-second-level`: `"A\n\n**\n\nB"` — `<p>A\n</p><ul><li><ul><li>\n</li></ul></li></ul><p>B</p>` (T:testEmptySecondLevelList).
    - `list-nesting--skip-level`: `"* a\n*** c"` — Missing levels get empty wrapper items: `<ul><li>a\n<ul><li><ul><li>c</li></ul></li></ul></li></ul>` (derived).
- __Mixed `*`/`#` lists (PHPWiki-style prefix inheritance)__ — id `list-mixed`
  - Input `list-mixed`: `"*Item A\n##Numbered 1\n##Numbered 2\n*Item B\n"`
  - Renders: `<ul><li>Item A<ol><li>Numbered 1</li><li>Numbered 2</li></ol></li><li>Item B</li></ul>` (newlines removed; T:testMixedList). With `m_allowPHPWikiStyleLists` (always true, L111) the leading bullet characters are replaced by the previous line's prefix and only the LAST character's type counts (L1244-1255): `##` under `*` means `*#`.
  - Markdown migration: Bullets and `1.` items at the corresponding indentation.
  - Edge cases / variants:
    - `list-mixed--reversed`: `"#Item A\n**Numbered 1\n**Numbered 2\n#Item B\n"` — `<ol><li>Item A<ul><li>Numbered 1</li><li>Numbered 2</li></ul></li><li>Item B</li></ol>` (T:testMixedList2).
    - `list-mixed--same-level`: `"* bullet A\n** bullet A_1\n*# number A_1\n* bullet B\n"` — Two sibling sub-lists in one item: `<ul><li>bullet A<ul><li>bullet A_1</li></ul><ol><li>number A_1</li></ol></li><li>bullet B</li></ul>` (T:testMixedListOnSameLevel).
    - `list-mixed--same-level-2`: `"* bullet A\n** bullet A_1\n## number A_1\n* bullet B\n"` — Same result as above (T:testMixedListOnSameLevel2).
    - `list-mixed--same-level-3`: `"* bullet 1\n## number 2\n** bullet 3\n## number 4\n* bullet 5\n"` — `<ul><li>bullet 1<ol><li>number 2</li></ol><ul><li>bullet 3</li></ul><ol><li>number 4</li></ol></li><li>bullet 5</li></ul>` (T:testMixedListOnSameLevel3).
    - `list-mixed--same-level-4`: `"# number 1\n** bullet 2\n## number 3\n** bullet 4\n# number 5\n"` — `<ol><li>number 1<ul><li>bullet 2</li></ul><ol><li>number 3</li></ol><ul><li>bullet 4</li></ul></li><li>number 5</li></ol>` (T:testMixedListOnSameLevel4).
    - `list-mixed--top-level-switch`: `"* a\n# b"` — Top-level type change closes the list and starts a sibling: `<ul><li>a\n</li></ul><ol><li>b</li></ol>` (derived; L1281-1314).
- __Multi-line list items (continuation lines start with a space)__ — id `list-continuation`
  - Input `list-continuation`: `"A list:\n* One\n continuing.\n* Two\n* Three\n"`
  - Renders: `A list:\n<ul><li>One\n continuing.\n</li><li>Two\n</li><li>Three\n</li></ul>` (T:testMultilineList1). A line starting with a space keeps the list open (L1656) and its text (including the leading space) joins the current `<li>`.
  - Markdown migration: Continuation text joined into the item (newline stripped).
  - Edge cases / variants:
    - `list-continuation--no-indent`: `"* a\nb"` — No leading space → the list ends: `<ul><li>a\n</li></ul>b` (derived).
    - `list-continuation--tab-indent`: `"* a\n\tb"` — Tab does not continue (only `' '` is checked at L1656): list ends, `\tb` follows (derived).
- __What ends a list__ — id `list-termination`
  - Input `list-termination`: `"* a\n\n* b"`
  - Renders: Any line start that is not `*`, `#` or space unwinds all open lists (L1655-1658, `unwindGeneralList` L1326-1334) — including a blank line. So a blank line splits one list into two: `<ul><li>a\n</li></ul><ul><li>b</li></ul>` (derived). No `<p>` is opened before a `*`/`#` line (L1760).
  - Markdown migration: Two Markdown lists.
  - Edge cases / variants:
    - `list-termination--heading`: `"* a\n!H"` — List closed, then `<h4>` (derived).
    - `list-termination--table`: `"* item\n|a|b"` — List closed, then a table — tables cannot live inside list items (derived).
    - `list-termination--then-paragraph`: `"* a\n\nb"` — `<ul><li>a\n</li></ul><p>b</p>` (derived).
- __Definition list `;term:definition`__ — id `definition-list`
  - Input `definition-list`: `";Bar:Foo"`
  - Renders: `<dl><dt>Bar</dt><dd>Foo</dd></dl>` (T:testDescription2). `;` at line start opens `<dl><dt>` (L1337-1345); the FIRST `:` closes `<dt>` and opens `<dd>` (L1819-1825); later colons are text. Every line is its own `<dl>` — the `\n` closes it (L1745). Not multi-line.
  - Markdown migration: `dt` → plain text, `dd` → `: text`, wrapped in newlines: `Bar: Foo` (`MarkdownDtDecorator`/`MarkdownDdDecorator`; bold terms become `**term**: def`, see upstream `testDefinitionList`).
  - Edge cases / variants:
    - `definition-list--empty-term`: `";:Foo"` — `<dl><dt></dt><dd>Foo</dd></dl>` — the classic JSPWiki indentation idiom (T:testDescription).
    - `definition-list--empty-both`: `";:"` — `<dl><dt></dt><dd /></dl>` (T:testDescription3).
    - `definition-list--colon-in-def`: `";Bar:Foo :-)"` — `<dl><dt>Bar</dt><dd>Foo :-)</dd></dl>` (T:testDescription4).
    - `definition-list--smileys`: `";Bar:Foo :-) ;-) :*]"` — `<dl><dt>Bar</dt><dd>Foo :-) ;-) :*]</dd></dl>` (T:testDescription5).
    - `definition-list--term-only`: `";term"` — `<dl><dt>term</dt></dl>` (derived).
    - `definition-list--consecutive`: `";a:b\n;c:d"` — Two lists: `<dl><dt>a</dt><dd>b</dd></dl>\n<dl><dt>c</dt><dd>d</dd></dl>` (derived).
    - `definition-list--smiley-line`: `";-) hi"` — Any `;` at line start: `<dl><dt>-) hi</dt></dl>` (derived).
    - `definition-list--url-term`: `";http://x.org:c"` — The colon inside the URL splits: dt `http`, dd `//x.org:c` (derived).
    - `definition-list--link-term`: `";[Main]:home"` — A colon inside `[...]` is consumed by the link scanner first: dt holds the Main link, dd `home` (derived).
    - `definition-list--next-line`: `";a:b\ncontinued"` — `<dl><dt>a</dt><dd>b</dd></dl>\ncontinued` (derived).
    - `definition-list--midline`: `"a ; b : c"` — Literal (derived).
    - `definition-list--tilde-cannot-escape`: `"~;a:b"` — `;` is not in the tilde-escape set (L1596-1598): output `~;a:b` with the tilde visible; use `~ ;a:b` instead (derived).
- __Horizontal rule `----`__ — id `hr`
  - Input `hr`: `"----"`
  - Renders: `<hr />` (T:testRuler). Needs 4+ dashes at line start; extra dashes are swallowed (L1133-1137); `startBlockLevel()` first. Text after the dashes on the same line continues as ordinary inline text.
  - Markdown migration: `<hr>` → `* * *`.
  - Edge cases / variants:
    - `hr--long`: `"------"` — `<hr />` (T:testLongRuler).
    - `hr--text-after`: `"----Foo"` — `<hr />Foo` (T:testRulerCombo).
    - `hr--midline`: `"Bar----Foo"` — Literal (T:testRulerCombo2).
    - `hr--one`: `"-"` — Literal (T:testShortRuler1).
    - `hr--two`: `"--"` — Literal (T:testShortRuler2).
    - `hr--three`: `"---"` — Literal (T:testShortRuler3).
    - `hr--escaped`: `"~----"` — Literal `----` (derived).
    - `hr--then-paragraph`: `"----\n\ntext"` — `<hr />\n<p>text</p>` (derived).
    - `hr--space-between`: `"- - - -"` — Literal (derived).
- __Forced line break (two backslashes)__ — id `line-break`
  - Input `line-break`: `"1\\\\2"`
  - Renders: `1<br />2` (T:testLinebreak; L1017-1031). Works anywhere in a line, not only at the end.
  - Markdown migration: `<br>` → two trailing spaces + newline (`MarkdownBrDecorator`).
  - Edge cases / variants:
    - `line-break--end-of-line`: `"\r\n[Recent Changes]\\\\\r\n[WikiEtiquette]\r\n\r\n[Find pages|Search]\\\\\r\n[Unused pages|UnusedPages]"` — `<p><a ...>Recent Changes</a><br />\n<a ...>WikiEtiquette</a>\n</p>\n<p><a ...>Find pages</a><br />\n<a ...>Unused pages</a></p>` (T:testParagraph4).
    - `line-break--escaped`: `"1~\\\\2"` — Literal two backslashes: `1\\2` (T:testLinebreakEscape).
    - `line-break--single-backslash`: `"a\\b"` — Literal (derived).
    - `line-break--four`: `"a\\\\\\\\b"` — Three make a clear-break, the fourth is text: `a<br clear="all" />\b` (derived).
    - `line-break--in-pre`: `"{{{\na\\\\b\n}}}"` — Literal inside `<pre>` (derived).
- __Clearing line break (three backslashes)__ — id `line-break-clear`
  - Input `line-break-clear`: `"1\\\\\\2"`
  - Renders: `1<br clear="all" />2` (T:testLinebreakClear; L1019-1024).
  - Markdown migration: Same as a plain `<br>` (clear is lost).
  - Edge cases / variants:
    - `line-break-clear--five`: `"a\\\\\\\\\\b"` — `a<br clear="all" /><br />b` (derived).
- __Tables `| cell | cell`__ — id `table`
  - Input `table`: `"|| heading || heading2 \n| Cell 1 | Cell 2 \n| Cell 3 | Cell 4\n\n"`
  - Renders: `<table class="wikitable" border="1"><tr class="odd"><th> heading </th><th> heading2 </th></tr>\n<tr><td> Cell 1 </td><td> Cell 2 </td></tr>\n<tr class="odd"><td> Cell 3 </td><td> Cell 4</td></tr>\n</table><p />` (T:testTable1). `|` at line start opens the table (with `startBlockLevel()`) and a `<tr>`; odd rows get `class="odd"` (L1549-1562). `||` → `<th>`, `|` → `<td>` (L1565-1579). Cell whitespace is preserved (no trimming). Each `\n` closes the `<tr>` (L1746-1748); the table ends at the first line that does not start with `|` (L1660-1663). There is no `<thead>`/`<tbody>`, no alignment syntax, and no colspan/rowspan in the core parser.
  - Markdown migration: Each row → `| cell | cell ` on its own line (`MarkdownTdDecorator`/`MarkdownThDecorator` both print `| `). Because JSPWiki emits no `<thead>`, the `|---|` separator (`MarkdownTheadDecorator`) is never produced — the output is not a valid GFM table and header cells are indistinguishable from data cells.
  - Edge cases / variants:
    - `table--no-spaces`: `"||heading||heading2\n|Cell 1| Cell 2\n| Cell 3 |Cell 4\n\n"` — `<table class="wikitable" border="1"><tr class="odd"><th>heading</th><th>heading2</th></tr>\n<tr><td>Cell 1</td><td> Cell 2</td></tr>\n<tr class="odd"><td> Cell 3 </td><td>Cell 4</td></tr>\n</table><p />` (T:testTable2).
    - `table--no-header`: `"|Cell 1| Cell 2\n| Cell 3 |Cell 4\n\n"` — `<table class="wikitable" border="1"><tr class="odd"><td>Cell 1</td><td> Cell 2</td></tr>\n<tr><td> Cell 3 </td><td>Cell 4</td></tr>\n</table><p />` (T:testTable3).
    - `table--mixed-cells`: `"Testtable\n||header|cell\n\n|cell||header"` — `||` / `|` can be mixed in a row; a blank line starts a new table (T:testTable5; full output under `block-without-blank-line--table`).
    - `table--link-with-pipe`: `"|Cell 1| Cell 2\n|[Cell 3|ReallyALink]|Cell 4\n\n"` — A `|` inside `[...]` does not split the cell (the link scanner consumes to `]`, L1374-1397): `...<tr><td><a class="wikipage" href="/test/Wiki.jsp?page=ReallyALink">Cell 3</a></td><td>Cell 4</td></tr>...` (T:testTableLink).
    - `table--escaped-pipe`: `"|Cell 1| Cell~| 2\n|[Cell 3|ReallyALink]|Cell 4\n\n"` — `~|` is a literal bar: `<td> Cell| 2</td>` (T:testTableLinkEscapedBar).
    - `table--styled-cell`: `"|%%(foo:bar;)test%%|no test\n"` — `<table class="wikitable" border="1"><tr class="odd"><td><span style="foo:bar;">test</span></td><td>no test</td></tr>\n</table>` (T:testSpanStyleTable).
    - `table--linebreak-in-cell`: `"|a\\\\b|c"` — `<td>a<br />b</td><td>c</td>` (derived).
- __Table delimiter edge cases__ — id `table-edge`
  - Input `table-edge`: `"|a|b|"`
  - Renders: A trailing `|` is NOT optional-and-ignored: it opens one more, empty cell, serialised as `<td />`: `<table class="wikitable" border="1"><tr class="odd"><td>a</td><td>b</td><td /></tr></table>` (derived; the last cell is closed only via `popElement("tr")`, which pads the `<tr>`, not the `<td>`, L540-542).
  - Markdown migration: Adds a trailing empty `| ` cell per row.
  - Edge cases / variants:
    - `table-edge--trailing-header`: `"||a||b||"` — Extra empty `<th />` at the end (derived).
    - `table-edge--triple-bar`: `"|||x"` — `<th></th><td>x</td>` — an empty header cell then a data cell; `|||` is not a colspan (derived).
    - `table-edge--empty-cell`: `"|a||b"` — `||` after a cell switches to a header cell: `<td>a</td><th>b</th>` (derived; cf. T:testTable5).
    - `table-edge--midline-bar`: `"a | b"` — Outside a table a non-initial `|` is literal (L1544-1546) (derived).
    - `table-edge--two-tables`: `"|a|b\n\n|c|d"` — Blank line → two tables with `<p />` between (derived; cf. T:testTable5).
    - `table-edge--row-classes`: `"|1\n|2\n|3\n|4"` — Rows alternate `class="odd"` / no class starting with odd (L1557-1560) (derived).
- __How `[...]` is classified (order matters)__ — id `link-dispatch`
  - Input `link-dispatch`: `"[Main] [http://x.org/] [JSPWiki:Main] [#1] [1] [{$pagename}] [{SET a=b}]"`
  - Renders: `handleOpenbracket` (L1347-1410) scans to the first `]` (plugins: to the balancing `}]`), across newlines, then `handleHyperlinks` (L864-1004) tests in this order: `{ALLOW`/`{DENY` → ACL (L868); `{SET` → metadata (L872); `{INSERT` or `{` not followed by `$` → plugin (L876); then `LinkParser` splits `text|ref|attrs` (LP L193-315) and: text starts with `{$` → variable (L907); ref starts with a known URI scheme → external/image (L910); ref contains `:` anywhere → InterWiki (L919); ref starts with `#` → footnote anchor (L952); ref is all digits (optional leading `-`, or empty) → footnote reference (L955); existing attachment → attachment/image (L962-970); ref contains `#` → page section link (L971-984); else page link (L985-995).
  - Markdown migration: Each kind is covered in its own entry.
- __Internal page link `[Page]` / `[text|Page]`__ — id `link-page`
  - Input `link-page`: `"This should be a [hyperlink]"`
  - Renders: Page exists: `This should be a <a class="wikipage" href="/test/Wiki.jsp?page=Hyperlink">hyperlink</a>` (T:testHyperlinks2). Missing page: `<a class="createpage" href="/test/Edit.jsp?page=X" title="Create &quot;X&quot;">text</a>` (T:testHyperlinksPluralMatch2; L282-285). Link text with no `|` is the raw bracket content, untrimmed; with `|` both parts are trimmed (LP L220-222).
  - Markdown migration: `[text](Page)`; when text equals the target, `[Page]()` (the JSPWiki-Markdown wiki-link form, `MarkdownADecorator`). Missing pages: `Edit.jsp?page=` is stripped by `trimLink`, giving the same forms.
  - Edge cases / variants:
    - `link-page--alias`: `"This should be a [here|HyperLink]"` — `<a class="wikipage" href="/test/Wiki.jsp?page=HyperLink">here</a>` (T:testHyperlinks5).
    - `link-page--spaces-in-name`: `"This should be a [hyperlink too]"` — Resolves to existing page HyperlinkToo: `<a class="wikipage" href="/test/Wiki.jsp?page=HyperlinkToo">hyperlink too</a>` (T:testHyperlinks3).
    - `link-page--untrimmed-text`: `"This should be a [  HyperLink  ]."` — `<a class="wikipage" href="/test/Wiki.jsp?page=HyperLink">  HyperLink  </a>.` (T:testHyperlinksCC2).
    - `link-page--trimmed-alias`: `"[ here | HyperLink ]"` — Text `here`, ref `HyperLink` (derived; LP L220-222).
    - `link-page--missing`: `"This should be a [HyperLinks]"` — `<a class="createpage" href="/test/Edit.jsp?page=HyperLinks" title="Create &quot;HyperLinks&quot;">HyperLinks</a>` (T:testHyperlinksPluralMatch2).
    - `link-page--plural`: `"This should be a [HyperLinks]"` — With only page HyperLink existing and `matchEnglishPlurals`: `href=".../Wiki.jsp?page=HyperLink"` text `HyperLinks` (T:testHyperlinksPluralMatch). Same input as above; the difference is page existence.
    - `link-page--two-camel`: `"[DiscussionAboutWiki] [WikiMarkupDevelopment]."` — (T:testHyperLinks6).
    - `link-page--space-page`: `"[Foo bar]"` — `<a class="wikipage" href="/test/Wiki.jsp?page=Foo%20bar">Foo bar</a>` (T:testSpacesInLinks1).
    - `link-page--many-spaces`: `"[Foo        bar]"` — Whitespace collapsed in the target only: `href="...page=Foo%20bar">Foo        bar</a>` (T:testSpacesInLinks2).
    - `link-page--form3-no-attrs`: `"[a|b|c]"` — Third part without `='` is ignored (LP L236): link text `a` to page `B` (derived).
    - `link-page--across-newline`: `"[foo\nbar]"` — The scanner crosses newlines; text `foo\nbar`, target cleaned to `FooBar` (derived).
    - `link-page--closing-bracket-first`: `"[a [b] c]"` — Scan stops at the first `]`: link text `a [b` (target `A B`), then literal ` c]` (derived).
    - `link-page--stray-close`: `"] This ] should be a HyperLink], and ThisToo."` — Unmatched `]` is literal (T:testHyperlinksCC6).
- __Page-name normalisation in links__ — id `link-page-name-cleaning`
  - Input `link-page-name-cleaning`: `"[?phobous]"`
  - Renders: `<a class="createpage" href="/test/Edit.jsp?page=Phobous" title="Create &quot;Phobous&quot;">?phobous</a>` (T:testPunctuatedWikiNames2). Targets go through `MarkupParser.cleanLink` = `TextUtil.cleanString(link, " ()&+,-=._$")` (MP L348-350): trim, collapse whitespace, drop other characters, capitalise the first letter and any letter after a dropped character (a space does NOT trigger capitalisation). Existing-page lookup additionally tries the legacy `wikifyLink` form, which is why `[hyperlink too]` finds `HyperlinkToo`. (`TextFormattingRules.txt` says new pages are named `ThisIsAlsoALink`; the code keeps the spaces.)
  - Markdown migration: Target text only.
  - Edge cases / variants:
    - `link-page-name-cleaning--leading-dash`: `"[-phobous]"` — `<a class="createpage" href="/test/Edit.jsp?page=-phobous" ...>-phobous</a>` (T:testPunctuatedWikiNames).
    - `link-page-name-cleaning--parens`: `"[Brightness (apical)]"` — `href="/test/Edit.jsp?page=Brightness%20%28apical%29"` (T:testPunctuatedWikiNames3).
    - `link-page-name-cleaning--ampersand`: `"[Foo&Bar]"` — With page Foo&Bar: `<a class="wikipage" href="/test/Wiki.jsp?page=Foo%26Bar">Foo&amp;Bar</a>` (T:testAmpersand1).
    - `link-page-name-cleaning--ampersand-spaced`: `"[Foo & Bar]"` — `href="...page=Foo%20%26%20Bar">Foo &amp; Bar</a>` (T:testAmpersand2).
    - `link-page-name-cleaning--underscore`: `"Link [test_page]"` — With page Test_page: `<a class="wikipage" href="/test/Wiki.jsp?page=Test_page">test_page</a>` (T:testExtraPagename1).
    - `link-page-name-cleaning--dot`: `"Link [test.page]"` — (T:testExtraPagename2).
    - `link-page-name-cleaning--leading-dot`: `"Link [.testpage_]"` — (T:testExtraPagename3).
    - `link-page-name-cleaning--scandic`: `"Link [ÅäTest]"` — `href="/test/Wiki.jsp?page=%C5%E4Test"` (T:testScandicPagename1).
    - `link-page-name-cleaning--slash`: `"[Foo/Bar]"` — Not an attachment → `/` is dropped: target `FooBar` (derived).
- __Link text is never parsed as markup__ — id `link-text-literal`
  - Input `link-text-literal`: `"[__bold__|Main]"`
  - Renders: Link text is added as escaped text (`createAnchor` L253-261), so markup is literal: `<a ... href=".../Main">__bold__</a>` (derived). HTML in link text is escaped (T:testXSS1, T:testHyperlinkJS1).
  - Markdown migration: `[__bold__](Main)`.
  - Edge cases / variants:
    - `link-text-literal--html`: `"[<b>x</b>|Main]"` — `&lt;b&gt;x&lt;/b&gt;` as link text (derived).
    - `link-text-literal--pipe-escape`: `"[a~|b|Main]"` — `~` is not processed inside brackets; split happens at the first `|`: text `a~`, ref `b`, attrs `Main` ignored (derived).
- __Empty link__ — id `link-empty`
  - Input `link-empty`: `"Empty link: []"`
  - Renders: `Empty link: <u></u>` (T:testEmptyLink). An empty target switches the type to EMPTY → `<u>text</u>` (L272-274, L287-289).
  - Markdown migration: `<u>` → `<!---->text{style:'text-decoration:underline;'}` (`MarkdownUnderlineDecorator`).
  - Edge cases / variants:
    - `link-empty--text-no-target`: `"[text|]"` — `<u>text</u>` (derived: empty ref → `isNumber("")` is true → footnote-ref path → EMPTY).
    - `link-empty--space`: `"[ ]"` — Target cleans to empty: `<u> </u>` (derived).
    - `link-empty--no-text`: `"[|Main]"` — Anchor to Main with empty text (derived).
- __External link `[url]` / `[text|url]`__ — id `link-external`
  - Input `link-external`: `"This should be a [link|http://www.regex.fi/]"`
  - Renders: `This should be a <a class="external" href="http://www.regex.fi/">link</a>` (T:testHyperlinksExt2). A ref is external when it starts with one of the IANA schemes in `LinkParsingOperations.EXTERNAL_LINKS` (`http: https: ftp: mailto: news: file: rtsp: mms: ldap: gopher: nntp: telnet: wais: prospero: imap: nfs: tip: pop: dav: sip: sips: tel: fax: modem: urn: go: h323: ipp: tftp: im: smb:` …). With `useOutlinkImage=true` (shipped default) an `<img class="outlink" src="/images/out.png" alt="" />` follows (L917, L714-727). `rel="nofollow"` when `useRelNofollow` (L333-335).
  - Markdown migration: `[link](http://www.regex.fi/)`; when text equals the URL, `[http://...]()` (upstream `testAnchor`). The outlink icon is ignored (`isNotIgnorableWikiMarkupLink`).
  - Edge cases / variants:
    - `link-external--bare`: `"This should be a [http://www.regex.fi/]"` — `<a class="external" href="http://www.regex.fi/">http://www.regex.fi/</a>` (T:testHyperlinksExt).
    - `link-external--nofollow`: `"This should be a [link|http://www.regex.fi/]"` — With `useRelNofollow=true`: `<a class="external" href="http://www.regex.fi/" rel="nofollow">link</a>` (T:testHyperlinksExtNofollow; same input, different config).
    - `link-external--quote-injection`: `"This should be a [link|http://www.haxored.com/\" onMouseOver=\"alert('Hahhaa');\"]"` — Quotes stay inside the href: `href="http://www.haxored.com/&quot; onMouseOver=&quot;alert('Hahhaa');&quot;"` (T:testHyperlinkJS1).
    - `link-external--xss`: `"[http://www.host.com/du=\"> <img src=\"foobar\" onerror=\"alert(document.cookie)\"/>]"` — Fully escaped in href and text (T:testXSS1).
    - `link-external--mailto`: `"[mail me|mailto:foo@bar.com]"` — `class="external" href="mailto:foo@bar.com"` (derived).
    - `link-external--ftp`: `"[ftp://ftp.example.org/f.txt]"` — External (derived).
    - `link-external--news`: `"[news:comp.lang.java]"` — External (derived).
    - `link-external--file`: `"[file:///etc/hosts]"` — External — `file:` is on the list (derived).
    - `link-external--ampersand`: `"[Example|https://example.com/?a=1&b=2]"` — `href="https://example.com/?a=1&amp;b=2"` (derived; cf. T:testHeadingHyperlinks3).
    - `link-external--protocol-relative`: `"[x|//example.com/]"` — Not a known scheme and no colon → treated as a page name, cleaned to `Example.com` (derived).
- __Link attributes `[text|ref|name='value' ...]`__ — id `link-attributes`
  - Input `link-attributes`: `"[Acme|http://www.acme.com/|id='foo' rel='Next']"`
  - Renders: `<a class="external" href="http://www.acme.com/" id="foo" rel="Next">Acme</a>` (derived from LP L226-306 and L370-377). Only parsed if the third part contains `='`; values must be single-quoted. Allowed names: `accesskey charset class dir hreflang id lang rel rev style tabindex target title type` (LP L160-162); `target` only `_blank _self _parent _top` and it also adds `rel="noreferrer"` (LP L165-166, L271-275). The first invalid name/value stops parsing (earlier attributes are kept, LP L298-305). Attributes apply to page, external, InterWiki, footnote and attachment anchors, but NOT to inline images (`handleImageLink` passes none, L776-786).
  - Markdown migration: Extra attributes → `[Acme](http://www.acme.com/){id='foo' rel='Next'}` (`MarkdownADecorator` three-arg form; upstream `testAnchor`).
  - Edge cases / variants:
    - `link-attributes--target-blank`: `"[Acme|http://www.acme.com/|target='_blank']"` — `target="_blank" rel="noreferrer"` (derived).
    - `link-attributes--bad-target`: `"[Acme|http://www.acme.com/|target='_new']"` — Rejected, plain external link (derived).
    - `link-attributes--class-override`: `"[Acme|http://www.acme.com/|class='big']"` — `class="big"` REPLACES `class="external"` (JDOM `setAttribute` replaces, L374) (derived).
    - `link-attributes--event-handler`: `"[Acme|http://www.acme.com/|onclick='alert(1)']"` — `onclick` not permitted → dropped (derived).
    - `link-attributes--double-quotes`: `"[Acme|http://www.acme.com/|title=\"x\"]"` — No `='` → ignored entirely (derived).
    - `link-attributes--rel-then-target`: `"[Acme|http://www.acme.com/|rel='Next' target='_blank']"` — The implicit `rel="noreferrer"` added by `target` overwrites `rel="Next"` (derived).
    - `link-attributes--page-link`: `"[Home|Main|title='Home page']"` — Page link with `title="Home page"` (derived).
- __InterWiki link `[Wiki:Page]`__ — id `link-interwiki`
  - Input `link-interwiki`: `"This should be a [link|JSPWiki:HyperLink]"`
  - Renders: `This should be a <a class="interwiki" href="http://jspwiki-wiki.apache.org/Wiki.jsp?page=HyperLink">link</a>` (T:testHyperlinksInterWiki1). Any ref containing `:` that is not an external scheme is InterWiki (`interWikiLinkAt` = `indexOf(':')`). The URL template from `jspwiki.interWikiRef.<Name>` gets `%s` replaced by the raw, un-encoded page part (L934-937). Outlink icon added only if the result is an external URL (L944-946). Unknown prefix → `<span class="error">No InterWiki reference defined in properties for Wiki called "X"!</span>` (L947-949).
  - Markdown migration: Not resolved in WYSIWYG mode: `[link](JSPWiki:HyperLink)` or `[JSPWiki:HyperLink]()`.
  - Edge cases / variants:
    - `link-interwiki--bare`: `"This should be a [JSPWiki:HyperLink]"` — Link text is the whole `JSPWiki:HyperLink` (T:testHyperlinksInterWiki2).
    - `link-interwiki--unencoded`: `"[Wikipedia:Main Page]"` — `href="http://www.wikipedia.com/wiki/Main Page"` — the space is not encoded (derived).
    - `link-interwiki--unknown`: `"[Nope:Page]"` — Error span (derived).
    - `link-interwiki--colon-in-title`: `"[Note: see this]"` — A colon in an ordinary page title makes it InterWiki: error span for wiki `Note` (derived).
    - `link-interwiki--relative`: `"[Edit:Main]"` — Relative template `Edit.jsp?page=%s`: `<a class="interwiki" href="Edit.jsp?page=Main">Edit:Main</a>`, no outlink icon (derived).
    - `link-interwiki--image`: `"[JSPWiki:logo.png]"` — Resolved URL matches the inline-image pattern → `<img class="inline" ...>` (derived; L939-941).
- __Link to a heading on another page `[Page#heading]`__ — id `link-section`
  - Input `link-section`: `"This should be a [here|HyperLink#heading]"`
  - Renders: `<a class="wikipage" href="/test/Wiki.jsp?page=HyperLink#section-HyperLink-Heading">here</a>` (T:testHyperlinksNamed1). The fragment is `section-` + encoded `Page-` + `wikifyLink(section)` with `%`→`_` (L971-981) — i.e. the same scheme as heading ids. Missing page → plain create link, fragment dropped (L982-983).
  - Markdown migration: `trimLink` rewrites `...#section-Page-Heading` to `Page#Heading`: `[here](HyperLink#Heading)`.
  - Edge cases / variants:
    - `link-section--no-alias`: `"This should be a [HyperLink#heading]"` — Text keeps the `#`: `>HyperLink#heading</a>` (T:testHyperlinksNamed2).
    - `link-section--multiword`: `"!Heading Too\r\nThis should be a [HyperLink#heading too]"` — `#section-HyperLink-HeadingToo` (T:testHyperlinksNamed3).
    - `link-section--non-ascii`: `"This should be a [HyperLink#headingwithnonASCIIZoltán]"` — `#section-HyperLink-HeadingwithnonASCIIZolt_E1n` (T:testHyperlinksNamed4).
    - `link-section--same-page`: `"[#heading]"` — There is no same-page section syntax: a ref starting with `#` is a FOOTNOTE ANCHOR, `<a class="footnote" name="ref-testpage-heading">[#heading]</a>` (derived; L952-954).
    - `link-section--missing-page`: `"[NoSuchPage#x]"` — `<a class="createpage" href="/test/Edit.jsp?page=NoSuchPage" ...>NoSuchPage#x</a>` (derived).
- __Footnote reference `[1]` / `[text|1]`__ — id `footnote-ref`
  - Input `footnote-ref`: `"Footnote[1]"`
  - Renders: `Footnote<a class="footnoteref" href="#ref-testpage-1">[1]</a>` (T:testFootnote1). Triggered when the ref passes `TextUtil.isNumber` (digits, optional leading `-`) — L955-957, L293-295. The visible text is `[` + link text + `]`.
  - Markdown migration: `#ref-Page-N` is recognised as a footnote link: `[1]()`; with custom text `[text](1)` (upstream `testAnchor`).
  - Edge cases / variants:
    - `footnote-ref--named`: `"this refers to the same footnote[Footnote number 1|1]"` — `<a class="footnoteref" href="#ref-testpage-1">[Footnote number 1]</a>` (derived; example from TextFormattingRules.txt).
    - `footnote-ref--negative`: `"[-5]"` — `isNumber` accepts a leading minus: footnote ref `href="#ref-testpage--5"` text `[-5]` (derived).
    - `footnote-ref--decimal`: `"[1.5]"` — Not a number → page link to `1.5` (derived).
    - `footnote-ref--padded`: `"[ 1 ]"` — No `|`, so the ref is ` 1 ` with spaces → not a number → page link `1` (derived).
- __Footnote target `[#1]` / `[text|#1]`__ — id `footnote-anchor`
  - Input `footnote-anchor`: `"[#2356] Footnote."`
  - Renders: `<a class="footnote" name="ref-testpage-2356">[#2356]</a> Footnote.` (T:testFootnote2; L297-305). Any ref starting with `#` is a footnote anchor — not only numbers. Text is escaped unless `allowHTML` (L300-304).
  - Markdown migration: The anchor has no `href`, so it is emitted as its text: literal `[#2356]` stays in the Markdown.
  - Edge cases / variants:
    - `footnote-anchor--html-escaped`: `"This should be a [#1 <strong>bold</strong>]"` — `<a class="footnote" name="ref-testpage-1 &lt;strong&gt;bold&lt;/strong&gt;">[#1 &lt;strong&gt;bold&lt;/strong&gt;]</a>` (T:testFootnote3, T:testEscapeHTMLWhenHTMLNotAllowed).
    - `footnote-anchor--html-allowed`: `"This should be a [#1 <b>bold</b>]"` — With `allowHTML=true`: text not escaped, `[#1 <b>bold</b>]` (T:testNoEscapeHTMLWhenHTMLAllowed).
    - `footnote-anchor--named`: `"[The other footnote|#2] The other footnote."` — `<a class="footnote" name="ref-testpage-2">[The other footnote]</a> The other footnote.` (derived; from TextFormattingRules.txt).
    - `footnote-anchor--word`: `"[#note]"` — `name="ref-testpage-note"` (derived).
- __Attachment link `[Page/file.ext]` / `[file.ext]`__ — id `link-attachment`
  - Input `link-attachment`: `"This should be an [attachment link|Test/TestAtt.txt]"`
  - Renders: With the attachment stored: `This should be an <a class="attachment" href="/test/attach/Test/TestAtt.txt">attachment link</a><a href="/test/PageInfo.jsp?page=Test/TestAtt.txt" class="infolink"><img src="/test/images/attachment_small.png" border="0" alt="(info)" /></a>` (T:testAttachmentLink; L342-364). Resolution is by `AttachmentManager.getAttachmentInfoName` — only EXISTING attachments; a bare `file.ext` is relative to the current page. `download=""` is added for force-download types (L347-349). The info icon depends on `useAttachmentImage` (L354-363).
  - Markdown migration: `attach?page=` and the current page prefix are stripped by `trimLink`: `[attachment link](Test/TestAtt.txt)`; the info link is dropped.
  - Edge cases / variants:
    - `link-attachment--gappy-name`: `"[Test page/TestAtt.txt]"` — Page part resolves with spaces: `href="/test/attach/TestPage/TestAtt.txt">Test page/TestAtt.txt</a>` + info link (T:testAttachmentLink3).
    - `link-attachment--relative`: `"[TestAtt.txt]"` — Attachment of the current page (T:testCollectingLinksAttachment collects `testpage/TestAtt.txt`).
    - `link-attachment--image`: `"[Test/pic.png]"` — Existing image attachment → `<img class="inline" src="/test/attach/Test/pic.png" alt="Test/pic.png" />` (derived; L965-967).
    - `link-attachment--missing`: `"[Test/missing.txt]"` — No such attachment → ordinary page link; `/` dropped by cleaning (derived).
- __Inline image by URL pattern__ — id `inline-image`
  - Input `inline-image`: `"Link [test|http://www.ecyrd.com/test.png]"`
  - Renders: `Link <img class="inline" src="http://www.ecyrd.com/test.png" alt="test" />` (T:testInlineImages). External (or InterWiki/attachment) refs whose lower-cased URL matches a glob in `jspwiki.translatorReader.inlinePattern.*` become `<img>` (L913-914, `isImageLink`). Shipped default pattern is only `*.png`; the glob must match the whole URL. The link text becomes `alt`.
  - Markdown migration: A plain `<img>` → `[src]()` — the alt text is lost (`MarkdownImageDecorator` simple form).
  - Edge cases / variants:
    - `inline-image--not-image`: `"Link [test|http://www.ecyrd.com/test.ppm]"` — `<a class="external" href="http://www.ecyrd.com/test.ppm">test</a>` (T:testInlineImages2).
    - `inline-image--site-pattern`: `"Link [test|http://images.com/testi]"` — Matches test pattern `http://images.com/*` → img (T:testInlineImages3).
    - `inline-image--jpg`: `"Link [test|http://foobar.jpg]"` — img with test config (T:testInlineImages4); a link with shipped defaults (only `*.png`).
    - `inline-image--no-text`: `"Link [http://foobar.jpg]"` — alt is the URL: `<img class="inline" src="http://foobar.jpg" alt="http://foobar.jpg" />` (T:testInlineImagesLink2).
    - `inline-image--uppercase-ext`: `"[http://x.org/A.PNG]"` — URL is lower-cased only for matching: img with original `src` (derived).
    - `inline-image--query`: `"[http://x.org/a.png?w=2]"` — `*.png` does not match → external link (derived).
    - `inline-image--attrs-ignored`: `"[pic|http://x.org/a.png|class='x']"` — Attributes are not applied to images (derived).
    - `inline-image--gif`: `"[http://x.org/a.gif]"` — Not in any configured pattern → external link (derived).
- __Image that links somewhere `[target|image-url]`__ — id `image-link`
  - Input `image-link`: `"Link [http://link.to/|http://foobar.jpg]"`
  - Renders: `Link <a class="external" href="http://link.to/"><img class="inline" src="http://foobar.jpg" alt="http://link.to/" /></a>` (T:testInlineImagesLink). In `handleImageLink` (L776-786) the link TEXT is the link target: an external URL → IMAGELINK; an existing page → IMAGEWIKILINK; otherwise it is only alt text.
  - Markdown migration: `<a><img></a>` → `[{Image src='http://foobar.jpg' alt='http://link.to/' link='http://link.to/'}]()` (translateImage path; attribute order align/height/width/alt/caption/link/border/style).
  - Edge cases / variants:
    - `image-link--page`: `"Link [SandBox|http://foobar.jpg]"` — With page SandBox: `<a class="wikipage" href="/test/Wiki.jsp?page=SandBox"><img class="inline" src="http://foobar.jpg" alt="SandBox" /></a>` (T:testInlineImagesLink3).
    - `image-link--missing-page`: `"[NoSuchPage|http://x.org/a.png]"` — Missing page → just `<img ... alt="NoSuchPage" />` (derived).
- __CamelCase auto-links (only when `camelCaseLinks=true`)__ — id `camelcase`
  - Input `camelcase`: `"This should be a HyperLink."`
  - Renders: Page exists: `This should be a <a class="wikipage" href="/test/Wiki.jsp?page=HyperLink">HyperLink</a>.` (T:testHyperlinksCC). Missing: `createpage` link (T:testHyperlinksCCNonExistant). Done in `flushPlainText` (L435-484) with `WIKIWORD_REGEX` (L148): preceded by start-of-text-run or non-alphanumerics, then uppercase+, lowercase+, uppercase+, alnum*. Off by default (`jspwiki.properties`); per-page override via page attribute read at parser init (L187-193). Never inside `{{{ }}}`.
  - Markdown migration: Rendered links → `[HyperLink]()` (only if the source engine had camelCase on).
  - Edge cases / variants:
    - `camelcase--missing`: `"This should be a HyperLink."` — No page: `<a class="createpage" href="/test/Edit.jsp?page=HyperLink" title="Create &quot;HyperLink&quot;">HyperLink</a>.` (T:testHyperlinksCCNonExistant; same input as main example, different page state).
    - `camelcase--lower-prefix`: `"This should be a nonHyperLink."` — Preceded by letters → no link (T:testHyperlinksCC3).
    - `camelcase--two`: `"This should be a HyperLink, and ThisToo."` — Both linked (T:testHyperlinksCC4).
    - `camelcase--mixed-with-bracket`: `"This should be a [HyperLink], and ThisToo."` — (T:testHyperlinksCC5).
    - `camelcase--first-and-last`: `"HyperLink, and ThisToo"` — (T:testHyperlinksCCFirstAndLast).
    - `camelcase--punctuation`: `"Punctuations: HyperLink,ThisToo."` — (T:testCCLinkWithPunctuation2).
    - `camelcase--sentence-end`: `"Test. Punctuation. HyperLink."` — (T:testCCLinkWithPunctuation).
    - `camelcase--italic`: `"''ItalicHyperLink''"` — (T:testCCLinkItalic).
    - `camelcase--bold-in-sentence`: `"Let's see, if a bold __HyperLink__ is correct?"` — (T:testCCLinkBold2).
    - `camelcase--scandic`: `"Onko tämä hyperlinkki: ÄitiSyöÖljyä?"` — Unicode case classes work: `href="/test/Wiki.jsp?page=%C4itiSy%F6%D6ljy%E4"` (T:testCCLinkWithScandics).
    - `camelcase--acronym`: `"HTML is not a WikiWord"` — `HTML` has no lowercase run → no link; `WikiWord` → link (derived).
    - `camelcase--digit`: `"Web2Go"` — Digit breaks the pattern → no link (derived).
    - `camelcase--mc`: `"McDonald"` — Matches (upper, lower, upper, alnum) → link (derived).
- __Suppressing CamelCase with `~` or `[`__ — id `camelcase-escape`
  - Input `camelcase-escape`: `"This should not be a ~HyperLink."`
  - Renders: `This should not be a HyperLink.` (T:testHyperlinksCCNegated). A prefix ending in `~` suppresses the link and the tilde is removed; a prefix containing `[` suppresses without removal (L451-464). With camelCase OFF nothing strips the tilde: `~HyperLink` renders as `~HyperLink` (derived — `handleTilde` only escapes its special characters, L1596-1608).
  - Markdown migration: In WYSIWYG mode the `~` is kept (L453-455), so the Markdown contains `~HyperLink`.
  - Edge cases / variants:
    - `camelcase-escape--start`: `"~HyperLinks should not be matched."` — (T:testHyperlinksCCNegated2).
    - `camelcase-escape--mid`: `"The page ~ASamplePage is not a hyperlink."` — (T:testHyperlinksCCNegated3).
    - `camelcase-escape--quoted`: `"The page \"~ASamplePage\" is not a hyperlink."` — `The page &quot;ASamplePage&quot; is not a hyperlink.` (T:testHyperlinksCCNegated4).
    - `camelcase-escape--double-bracket`: `"This should not be a [[HyperLink]"` — `This should not be a [HyperLink]` (T:testNoHyperlink).
- __Bare URLs (only with `camelCaseLinks=true`)__ — id `bare-url`
  - Input `bare-url`: `"This should be a link: http://www.foo.bar/ANewHope/.  Is it?"`
  - Renders: `This should be a link: <a class="external" href="http://www.foo.bar/ANewHope/">http://www.foo.bar/ANewHope/</a>.  Is it?` (T:testHyperlinksCCURLs3). Bare URLs are recognised by the SAME CamelCase regex (L148), so with the shipped default (`camelCaseLinks=false`) they are plain text; `plainUris` is reserved and unused (L132-134). Only `http://`, `https://`, `mailto:` are matched; allowed characters `[A-Za-z0-9_/.+?#-@=&;~%]` (no `:` after the scheme, no `,`, no parentheses). One trailing `.` or `,` is excluded (L467-472, L743-746). Image URLs become inline images (L750-751).
  - Markdown migration: `[http://...]()`.
  - Edge cases / variants:
    - `bare-url--alone`: `"http://www.foo.bar/ANewHope/"` — `<a class="external" href="http://www.foo.bar/ANewHope/">http://www.foo.bar/ANewHope/</a>` — the CamelCase inside is not linked (T:testHyperlinksCCURLs).
    - `bare-url--mailto`: `"mailto:foo@bar.com"` — (T:testHyperlinksCCURLs2).
    - `bare-url--parens`: `"This should be a link: (http://www.foo.bar/ANewHope/)  Is it?"` — `(` and `)` are outside the link (T:testHyperlinksCCURLs4).
    - `bare-url--end-of-line`: `"This should be a link: http://www.foo.bar/ANewHope/\nIs it?"` — (T:testHyperlinksCCURLs5).
    - `bare-url--markup-inside`: `"This should not be a link: http://''some.server''/wiki//test/Wiki.jsp\nIs it?"` — `http://<i>some.server</i>/wiki//test/Wiki.jsp` — markup wins, no link (T:testHyperlinksCCURLs6).
    - `bare-url--query`: `"http://www.foo.bar/ANewHope?q=foobar&gobble=bobble+gnoo"` — `href="http://www.foo.bar/ANewHope?q=foobar&amp;gobble=bobble+gnoo"` (T:testHyperlinksCCURLs7).
    - `bare-url--tilde-path`: `"http://www.foo.bar/~ANewHope/"` — (T:testHyperlinksCCURLs8).
    - `bare-url--percent`: `"http://www.foo.bar/%7EANewHope/"` — (T:testHyperlinksCCURLs9).
    - `bare-url--port`: `"http://host:8080/x"` — The link stops at `:`: `<a class="external" href="http://host">http://host</a>:8080/x` (derived).
    - `bare-url--comma`: `"See http://x.org/a,b"` — Link `http://x.org/a`, then `,b` (derived).
    - `bare-url--image`: `"https://example.com/a.png"` — `<img class="inline" src="https://example.com/a.png" alt="https://example.com/a.png" />` (derived).
    - `bare-url--escaped`: `"~http://example.com/"` — Tilde removed, no link (derived; L451-464).
    - `bare-url--ftp`: `"ftp://example.com/"` — Never auto-linked (scheme not in the regex) (derived).
- __`[[` literal bracket__ — id `double-bracket-escape`
  - Input `double-bracket-escape`: `"[[HyperLink], and this [[Neither]."`
  - Renders: `[HyperLink], and this [Neither].` (T:testNoHyperlink3). A run of N `[` outputs N-1 `[` as text and the rest is ordinary text (L1352-1371); the matching `]` is just a literal.
  - Markdown migration: WYSIWYG mode keeps both brackets (L1353-1355), so `[[HyperLink]` survives verbatim — in Markdown that is text followed by a bracket, not an escape.
  - Edge cases / variants:
    - `double-bracket-escape--four`: `"This should not be a [[[[HyperLink]"` — `This should not be a [[[HyperLink]` (T:testNoHyperlink2).
    - `double-bracket-escape--plugin`: `"There is [[{NoPlugin}] here."` — `There is [{NoPlugin}] here.` (T:testNoPlugin).
    - `double-bracket-escape--at-end`: `"What if this is the last char [["` — `What if this is the last char [` (T:testErroneousHyperlink2).
    - `double-bracket-escape--tilde`: `"~[NotALink]"` — Same effect via tilde: `[NotALink]` (derived).
- __Unterminated `[` swallows the rest of the page__ — id `unterminated-bracket`
  - Input `unterminated-bracket`: `"What if this is the last char ["`
  - Renders: `What if this is the last char ` — the `[` itself disappears (T:testErroneousHyperlink). If no `]` is found before end of input, everything after the `[` is emitted as escaped plain text with CamelCase disabled (L1399-1407): no paragraphs, bold, lists etc. for the rest of the page.
  - Markdown migration: Text.
  - Edge cases / variants:
    - `unterminated-bracket--rest-of-page`: `"a [b\n\n__c__"` — `a b\n\n__c__` — no `<p>`, no `<b>` (derived).
    - `unterminated-bracket--plugin`: `"Test [{INSERT SamplePlugin\n\na+b{}\nGlob.\n}"` — `Test {INSERT SamplePlugin\n\na+b{}\nGlob.\n}` (T:testPluginNoEnd).
- __Tilde escape `~x`__ — id `tilde-escape`
  - Input `tilde-escape`: `"~__not bold~__"`
  - Renders: `__not bold__` (derived). `~` followed by one of `| ~ \ * # - ! ' _ [ { ] } %` outputs that character plus the whole run of identical characters that follows, literally (L1596-1605). Any other following character: the `~` is a literal tilde (L1606-1608). `;` and `:` cannot be escaped this way.
  - Markdown migration: WYSIWYG mode keeps the tilde (L1599-1601): `~__not bold~__` appears verbatim in the Markdown.
  - Edge cases / variants:
    - `tilde-escape--italic`: `"~''x~''"` — `''x''` (derived).
    - `tilde-escape--tt`: `"~{{x~}}"` — `{{x}}` (derived).
    - `tilde-escape--list`: `"~* not a list"` — `* not a list` (derived).
    - `tilde-escape--heading`: `"~!!not a heading"` — `!!not a heading` (derived).
    - `tilde-escape--percent`: `"~%%foo test~%%\n"` — `%%foo test%%\n` (T:testSpanEscape).
    - `tilde-escape--tilde`: `"a~~b"` — `a~b` (derived).
    - `tilde-escape--tilde-run`: `"~~~~"` — `~~~` — first `~` escapes the run of three (derived).
    - `tilde-escape--other-char`: `"~x"` — Literal `~x` (derived).
    - `tilde-escape--close-bracket`: `"~] and ~}"` — `] and }` (derived).
    - `tilde-escape--backslashes`: `"~\\\\\\"` — All three backslashes literal (derived).
- __`~ ` (tilde + space) is a zero-width separator__ — id `tilde-space`
  - Input `tilde-space`: `"H2%%sub 2%%~ O"`
  - Renders: `H2<span class="sub">2</span>O` (T:testBlankEscape). `~` followed by a space consumes both and outputs nothing (L1589-1594). It also clears line-start state, so it neutralises any line-start construct, and it separates a closing `%%` from following letters.
  - Markdown migration: WYSIWYG keeps `~ ` (L1590-1592) → literal `~ ` in the Markdown.
  - Edge cases / variants:
    - `tilde-space--join`: `"a~ b"` — `ab` (derived).
    - `tilde-space--escape-dl`: `"~ ;a:b"` — `;a:b` literal (derived).
    - `tilde-space--escape-heading`: `"~ !x"` — `!x` literal (derived).
- __Plugin `[{Name args}]` / `[{INSERT Name WHERE args}]`__ — id `plugin`
  - Input `plugin`: `"[{INSERT org.apache.wiki.plugin.SamplePlugin WHERE text=test}]"`
  - Renders: `test` — the plugin's HTML output inserted in place (T:testPluginInsert). Recognised by `{INSERT` or `{` not followed by `$` (L876-897). Name pattern `\{?(INSERT)?\s*([\w\._]+)[ \t]*(WHERE)?[ \t]*` (`DefaultPluginManager`); arguments are `name=value` or `name='quoted value'` pairs (StreamTokenizer, `\'` escapes a quote). The bracket scanner balances nested `[{`…`}]` (L1375-1397). Plugin output is not re-parsed as wiki text.
  - Markdown migration: Echoed as source with `()` appended by `JSPWikiToMarkdownMarkupParser`: `[{INSERT org.apache.wiki.plugin.SamplePlugin WHERE text=test}]()`; newlines in the command become `<br/>` → hard breaks. `Image` and `Form*` plugins are executed instead and converted by the image/form handlers (`[{Image src='...'}]()`).
  - Edge cases / variants:
    - `plugin--short`: `"[{SamplePlugin text=test}]"` — `test` (T:testPluginNoInsert).
    - `plugin--insert-short-name`: `"[{INSERT SamplePlugin WHERE text=test}]"` — (T:testShortPluginInsert).
    - `plugin--two-on-line`: `"[{INSERT SamplePlugin WHERE text=test}] [{INSERT SamplePlugin WHERE text=test2}]"` — `test test2` (T:testShortPluginInsert2).
    - `plugin--quoted-arg`: `"[{INSERT SamplePlugin WHERE text='test me now'}]"` — `test me now` (T:testPluginQuotedArgs).
    - `plugin--escaped-quotes`: `"[{INSERT SamplePlugin WHERE text='test \\'me too\\' now'}]"` — `test 'me too' now` (T:testPluginDoublyQuotedArgs).
    - `plugin--html-output`: `"[{INSERT org.apache.wiki.plugin.SamplePlugin WHERE text='<b>Foo</b>'}]"` — `<b>Foo</b>` — output is raw HTML (T:testPluginHTMLInsert).
    - `plugin--output-not-wiki`: `"[{INSERT SamplePlugin WHERE text=PageContent}]"` — `PageContent` (no CamelCase link) (T:testPluginWikiText).
    - `plugin--arg-not-wiki`: `"[{INSERT SamplePlugin WHERE text='----'}]"` — `----` (T:testPluginWikiText2).
    - `plugin--bracket-in-arg`: `"Test [{INSERT SamplePlugin text=']'}]"` — `Test ]` (T:testPluginEnd).
    - `plugin--brackets-in-arg`: `"Test [{INSERT SamplePlugin text='a[]+b'}]"` — `Test a[]+b` (T:testPluginEnd2).
    - `plugin--brace-in-arg`: `"Test [{INSERT SamplePlugin text='}'}]"` — `Test }` (T:testPluginEnd4).
    - `plugin--inline-in-text`: `"Today: [{INSERT JavaScriptPlugin}] ''day''."` — (T:testPluginInsertJS).
    - `plugin--then-paragraph`: `"[{Counter}]\n\n__File type sniffing__ is a way of identifying the content type of a document.\n\nIn UNIX, the file(1) command can be used."` — `<p>1\n</p><p><b>File type sniffing</b> ...</p>\n<p>In UNIX, ...</p>` (T:testParagraph6).
    - `plugin--toc`: `"[{TableOfContents}]"` — Core plugin, typical page usage (derived: output depends on the plugin).
- __Multi-line plugins and plugin body__ — id `plugin-body`
  - Input `plugin-body`: `"Test [{INSERT SamplePlugin\ntext=PageContent\n\n123\n456\n}]"`
  - Renders: `Test PageContent (123+456+)` (T:testMultilinePluginBodyContent). Arguments may span lines; everything after the first empty line is passed as the `_body` parameter (`DefaultPluginManager.parseArgs`).
  - Markdown migration: Echoed source; body newlines become `<br/>` then Markdown hard breaks (upstream `testPlugin`).
  - Edge cases / variants:
    - `plugin-body--multiline-args`: `"Test [{INSERT SamplePlugin WHERE\n text=PageContent}]"` — `Test PageContent` (T:testMultilinePlugin1).
    - `plugin-body--extra-blank`: `"Test [{INSERT SamplePlugin\ntext=PageContent\n\n\n123\n456\n}]"` — `Test PageContent (+123+456+)` (T:testMultilinePluginBodyContent2).
    - `plugin-body--no-args`: `"Test [{INSERT SamplePlugin\n\n123\n456\n}]"` — `Test  (123+456+)` (T:testMultilinePluginBodyContent3).
    - `plugin-body--trailing-space`: `"Test [{INSERT SamplePlugin \n\n123\n456\n}]"` — `Test  (123+456+)` (T:testMultilinePluginBodyContent4).
    - `plugin-body--brackets`: `"Test [{INSERT SamplePlugin\n\na[]+b\n}]"` — `Test  (a[]+b+)` (T:testPluginEnd3).
    - `plugin-body--braces`: `"Test [{INSERT SamplePlugin\n\na[]+b{}\nGlob.\n}]"` — `Test  (a[]+b{}+Glob.+)` (T:testPluginEnd5).
    - `plugin-body--double-brace-end`: `"Test [{INSERT SamplePlugin\n\na[]+b{}\nGlob.\n}}]"` — `Test  (a[]+b{}+Glob.+})` (T:testPluginEnd6).
    - `plugin-body--nested`: `"Test [{INSERT SamplePlugin\n\n[{SamplePlugin}]\nGlob.\n}}]"` — `Test  ([{SamplePlugin}]+Glob.+})` (T:testNestedPlugin1).
    - `plugin-body--nested-variable`: `"[{SET foo='bar'}]Test [{INSERT SamplePlugin\n\n[{SamplePlugin text='[{$foo}]'}]\nGlob.\n}}]"` — `Test  ([{SamplePlugin text='[bar]'}]+Glob.+})` (T:testNestedPlugin2).
- __Unknown plugin__ — id `plugin-error`
  - Input `plugin-error`: `"Test [{SamplePlugino foo='bar'}]"`
  - Renders: `Test JSPWiki : testpage - Plugin insertion failed: Could not find plugin SamplePlugino<span class="error">JSPWiki : testpage - Plugin insertion failed: Could not find plugin SamplePlugino</span>` — the message appears twice (T:testMissingPlugin; L885-895).
  - Markdown migration: Echoed as `[{SamplePlugino foo='bar'}]()` (not executed).
- __Variable `[{$name}]`__ — id `variable`
  - Input `variable`: `"[{$pagename}]"`
  - Renders: `testpage` (T:testVariableInsert). A `VariableContent` node (L907-909) is evaluated at render time and XML-escaped (`VariableContent.getValue`). Unknown variable → the plain text `No such variable: ...` (no error span: `makeError(...).getText()`). Detection looks at the link TEXT, so a `|ref` part is ignored.
  - Markdown migration: Echoed as `[{$pagename}]`. The `()` suffix is probably lost because `VariableContent` overrides `getText()` (uncertain).
  - Edge cases / variants:
    - `variable--encoding`: `"[{$encoding}]\n\n__File type sniffing__ is a way of identifying the content type of a document.\n\nIn UNIX, the file(1) command can be used."` — `<p>ISO-8859-1\n</p><p><b>File type sniffing</b> ...` (T:testParagraph7).
    - `variable--applicationname`: `"[{$applicationname}]"` — Application name (derived).
    - `variable--unknown`: `"[{$nosuchvar}]"` — Plain-text `No such variable: ...` message (derived).
    - `variable--with-ref`: `"[{$pagename}|Other]"` — Still a variable (`testpage`), the ref is ignored (derived; L907).
    - `variable--escaped-value`: `"Foobar.[{SET name='<b>danger</b>'}] [{$name}]"` — `Foobar. &lt;b&gt;danger&lt;/b&gt;` (T:testSetHTML).
- __Page metadata `[{SET name=value}]`__ — id `metadata-set`
  - Input `metadata-set`: `"Foobar.[{SET name=foo}]"`
  - Renders: `Foobar.` — renders nothing; sets page attribute `name=foo` (T:testSet1; L822-851). Name/value split on the first `=`, both trimmed; one leading and one trailing `'` stripped; `{$var}` references in the value are expanded (L842). Detection is a PREFIX test on `{SET` (`isMetadata`), checked before plugins.
  - Markdown migration: Echoed as `[{SET name=foo}]()`.
  - Edge cases / variants:
    - `metadata-set--spaces`: `"Foobar.[{SET name = foo}]"` — (T:testSet2).
    - `metadata-set--unquoted-spaces`: `"Foobar.[{SET name= Janne Jalkanen}]"` — Value `Janne Jalkanen` (T:testSet3).
    - `metadata-set--variable-ref`: `"Foobar.[{SET name='Janne Jalkanen'}][{SET too='{$name}'}]"` — `too` = `Janne Jalkanen` (T:testSet4).
    - `metadata-set--then-paragraph`: `"[{SET foo=bar}]\n\n__File type sniffing__ is a way of identifying the content type of a document.\n\nIn UNIX, the file(1) command can be used."` — No empty leading `<p>`: `<p><b>File type sniffing</b> ...` (T:testParagraph8).
    - `metadata-set--invalid`: `"[{SET foo}]"` — Renders NOTHING: the `Invalid SET found` error element is returned by `handleMetadata` but never added to the document (L845-848) (derived).
    - `metadata-set--prefix-quirk`: `"[{SETTINGS x=y}]"` — Anything starting `{SET` is metadata: sets `x=y`, renders nothing (derived).
    - `metadata-set--alias`: `"[{SET alias='Main'}]"` — Common page-redirect attribute; renders nothing (derived).
- __Access control `[{ALLOW action principals}]`__ — id `acl`
  - Input `acl`: `"[{ALLOW view Admin}]"`
  - Renders: Renders nothing; adds an ACL entry to the page (L788-817). Only parsed when a user database and authorizer exist (L206-208). `DefaultAclManager.parseAcl` skips the first token, so `[{DENY ...}]` (also matched by `isAccessRule`) GRANTS exactly like `ALLOW`. Principals are comma-separated. Invalid rules produce an error element that is never attached (L812-814) → nothing visible.
  - Markdown migration: Echoed as `[{ALLOW view Admin}]()`.
  - Edge cases / variants:
    - `acl--multiple`: `"[{ALLOW edit Janne,Admin}]"` — Two principals (derived).
    - `acl--deny`: `"[{DENY view Guest}]"` — Parsed as a grant of `view` to Guest (derived).
    - `acl--invalid`: `"[{ALLOW}]"` — Nothing rendered (derived).
- __Inline style/class `%%class text%%`, `%%(css)text%%`__ — id `style-span`
  - Input `style-span`: `"%%foo test%%\n"`
  - Renders: `<span class="foo">test</span>\n` (T:testSpanStyle1). `handleDiv` (L1441-1530): after `%%`, `(` starts inline CSS (balanced parens, backslashes dropped, L1415-1433); a letter starts a class name read up to `(`/space/tab/CR/LF, where `.` separates classes and every char outside `[A-Za-z0-9_-]` is deleted (L1464-1467; non-ASCII letters too). `%%class(css)` gives both. ONE space/tab after the class is consumed. If anything non-blank follows on the same line it is a `<span>`, otherwise a `<div>` (L1512-1522). Attribute order is `style` then `class`.
  - Markdown migration: Class span → `text {.foo}`; style span → `text { style=' foo: bar;' }` (styles lower-cased and normalised; `font-weight:bold` → `**`, `font-style:italic` → `_`) (`MarkdownPlainTextCssDecorator`/`...CssSpecialDecorator`).
  - Edge cases / variants:
    - `style-span--css`: `"%%(foo:bar;)test%%\n"` — `<span style="foo:bar;">test</span>\n` (T:testSpanStyle2).
    - `style-span--after-text`: `"Johan %%(foo:bar;)test%%\n"` — (T:testSpanStyle3).
    - `style-span--slash-close`: `"Johan %%(foo:bar;)test/%\n"` — `/%` also closes (T:testSpanStyle4; L1532-1540).
    - `style-span--nested-parens`: `"Johan %%(color: rgb(1,2,3);)test%%\n"` — `<span style="color: rgb(1,2,3);">test</span>` (T:testSpanNested).
    - `style-span--two-spaces`: `"%%foo  two%%"` — Only one space eaten: `<span class="foo"> two</span>` (derived).
    - `style-span--class-and-css`: `"%%zoo(color:red) x%%"` — `<span style="color:red" class="zoo"> x</span>` (derived).
    - `style-span--multi-class`: `"%%a.b c%%"` — `<span class="a b">c</span>` (derived).
    - `style-span--nested`: `"%%a x %%b y%% z%%"` — `<span class="a">x <span class="b">y</span> z</span>` (derived; stack at L106).
    - `style-span--multiline`: `"%%foo a\nb%%"` — A span may cross a soft newline: `<span class="foo">a\nb</span>` (derived).
    - `style-span--non-ascii-class`: `"%%café x%%"` — Class becomes `caf` (non-ASCII stripped; regex checked in jshell) (derived).
    - `style-span--punct-class`: `"%%a:b#c x%%"` — Class `abc` (derived).
    - `style-span--close-then-letter`: `"H2%%sub 2%%O"` — `%%` followed directly by a letter is parsed as a NEW opener (class `O`; nothing follows on the line so it is an empty `<div>` nested in the span) instead of a close (derived) — hence the `%%~ O` idiom.
    - `style-span--slash-close-then-letter`: `"%%(color:red)a/%b"` — Same trap for `/%`: opens class `b` instead of closing (derived).
    - `style-span--class-swallows-closer`: `"%%foo%% text"` — The class name is read up to whitespace, so `foo%%` is cleaned to `foo` and the intended closer is consumed: `<span class="foo">text</span>` left open (derived).
- __Block style/class `%%class` … `%%` on their own lines__ — id `style-div`
  - Input `style-div`: `"%%foo\ntest\n%%\n"`
  - Renders: `<div class="foo">\ntest\n</div>\n` (T:testDivStyle1). Opening a div calls `startBlockLevel()` (closes the open `<p>`); the newline after the opener stays inside the div. A blank line before `%%` does not open a `<p>` (L1759). Blank lines inside the div create `<p>` elements inside it.
  - Markdown migration: `\n` + content + ` {.foo}` + `\n` (class) or ` { style='...' }` (CSS) — the attribute block is appended after the content.
  - Edge cases / variants:
    - `style-div--two-classes`: `"%%foo.bar\ntest\n%%\n"` — `<div class="foo bar">` (T:testDivStyle2).
    - `style-div--css`: `"%%(foo:bar;)\ntest\n%%\n"` — `<div style="foo:bar;">` (T:testDivStyle3).
    - `style-div--class-css`: `"%%zoo(foo:bar;)\ntest\n%%\n"` — `<div style="foo:bar;" class="zoo">` (T:testDivStyle4).
    - `style-div--classes-css`: `"%%zoo1.zoo2(foo:bar;)\ntest\n%%\n"` — `<div style="foo:bar;" class="zoo1 zoo2">` (T:testDivStyle5).
    - `style-div--paragraphs-inside`: `"%%information\nline 1\n\nline 2\n%%"` — `<div class="information">\nline 1\n<p>line 2\n</p></div>\n` (derived).
    - `style-div--nested`: `"%%outer\n%%inner\nx\n%%\n%%"` — `<div class="outer">\n<div class="inner">\nx\n</div>\n</div>` (derived).
    - `style-div--slash-close`: `"%%foo\ntest\n/%\n"` — `/%` closes the div (derived).
    - `style-div--unclosed`: `"%%foo\ntext"` — Div runs to end of page (derived).
    - `style-div--trailing-space`: `"%%foo   \ntext\n%%"` — Whitespace-only remainder → still a div (derived; `eol.trim().isEmpty()`).
- __Stray `%%` / `/%`__ — id `style-close-stray`
  - Input `style-close-stray`: `"100%% sure"`
  - Renders: `100 sure` — `%%` not followed by `(` or a letter is a close; with nothing open it is silently deleted (L1477-1492) (derived).
  - Markdown migration: Text.
  - Edge cases / variants:
    - `style-close-stray--single-percent`: `"50% off"` — Literal (derived).
    - `style-close-stray--slash-percent`: `"a/%b"` — With no open block `/` and `%` are literal: `a/%b` (derived).
    - `style-close-stray--digit-after`: `"%%1abc x%%"` — A digit cannot start a class, so both `%%` are treated as closes and vanish: `1abc x` (derived).
- __`javascript:` in `%%(...)` styles__ — id `style-javascript`
  - Input `style-javascript`: `"%%(visibility: hidden; background-image:url(javascript:alert('X')))%%\nTEST"`
  - Renders: `<span class="error">Attempt to output javascript!</span>\nTEST` (T:testSpanJavascript). The CSS is HTML-unescaped and rejected if it contains `javascript:` (L1496-1509); no block is opened, so the following `%%` closes nothing.
  - Markdown migration: Error span → `Attempt to output javascript! {.error}`.
  - Edge cases / variants:
    - `style-javascript--entity-obfuscated`: `"%%(background:url(&#106;avascript:alert(1)))x%%"` — Entities are decoded before the check → same error, then `x` (derived).
- __Raw HTML is escaped (allowHTML=false)__ — id `html-escaping`
  - Input `html-escaping`: `"<b>Test</b>"`
  - Renders: `&lt;b&gt;Test&lt;/b&gt;` (T:testHTML). `flushPlainText` escapes `<`, `>`, `"` and bare `&` (L425-426). With `jspwiki.translatorReader.allowHTML=true` text passes through raw (T:testHTMLWhenAllowed: `<p>` → `<p>`), but `{{{ }}}` content is always escaped.
  - Markdown migration: The decoded text `<b>Test</b>` is printed as-is into the Markdown source (becomes live HTML for a Markdown renderer that allows HTML) — likely.
  - Edge cases / variants:
    - `html-escaping--p`: `"<p>"` — `&lt;p&gt;` (T:testHTML2); with allowHTML: `<p>` (T:testHTMLWhenAllowed).
    - `html-escaping--comment`: `"<!-- hidden -->"` — No comment syntax exists in JSPWiki core: `&lt;!-- hidden --&gt;` shown literally (derived).
    - `html-escaping--quotes`: `"a \"q\" 'q'"` — `a &quot;q&quot; 'q'` (derived).
    - `html-escaping--script`: `"<script>alert(1)</script>"` — Escaped (derived).
    - `html-escaping--comparison`: `"a > b < c"` — `a &gt; b &lt; c` (derived).
- __HTML entities pass through__ — id `entities`
  - Input `entities`: `"& &darr; foo&nbsp;bar &nbsp;&quot; &#2020;&"`
  - Renders: `&amp; &darr; foo&nbsp;bar &nbsp;&quot; &#2020;&amp;` (T:testHTMLEntities). `TextUtil.escapeHTMLEntities` keeps any `&` + letters/digits (or `#` + …) + `;` untouched and escapes other `&` — it checks the shape only, not whether the entity exists.
  - Markdown migration: Decoded characters in the Markdown text.
  - Edge cases / variants:
    - `entities--apos`: `"Janne&apos;s test"` — `Janne&apos;s test` (T:testHTMLEntities1).
    - `entities--named`: `"&Auml;"` — `&Auml;` (T:testHTMLEntities2).
    - `entities--hex`: `"&#x20AC;"` — Preserved (derived).
    - `entities--bare-ampersand`: `"AT&T"` — `AT&amp;T` (derived).
    - `entities--bogus`: `"&bogus;"` — Passed through raw as `&bogus;` (derived).
    - `entities--double-ampersand`: `"a && b"` — `a &amp;&amp; b` (derived).
- __No typographic substitution__ — id `typography-none`
  - Input `typography-none`: `"It's -- \"quoted\" (c) ... 1/2"`
  - Renders: `It's -- &quot;quoted&quot; (c) ... 1/2` (derived): the parser has no smart quotes, dash, ellipsis or symbol conversion; only HTML escaping.
  - Markdown migration: Text.
- __Characters illegal in XML__ — id `control-characters`
  - Input `control-characters`: `"Test \u001d foo"`
  - Renders: Output contains a JDOM error message instead of the text (T:testIllegalXML; `IllegalDataException` caught in `flushPlainText`, L489-492, and `cleanupSuspectData` L1698-1707 renders bad chars as `0x..`).
  - Markdown migration: Error text.
- __Other characters with no meaning of their own__ — id `punctuation-literals`
  - Input `punctuation-literals`: `"a: b / c % d ] e } f"`
  - Renders: All literal (derived): `:` only matters inside a `;` definition line, `/` only before `%` with an open `%%` block, `%` only as `%%`, and lone `]`/`}` are text.
  - Markdown migration: Text.
- __Very long lines__ — id `line-length-limit`
  - Renders: Look-ahead (`peekAheadLine`, used for headings, the `%%` span/div decision and the paragraph decision) pushes back at most `PUSHBACK_BUFFER_SIZE` = 10240 characters (MP L50, L405-418); longer lines are truncated for the look-ahead with a warning (T:testDeadlySpammer only asserts no crash). No corpus input (it would need a generated 10K+ character line).
  - Markdown migration: n/a.

## Uncertain or notable findings

- `variable`: whether `JSPWikiToMarkdownMarkupParser`'s `text.append("()")` survives on a `VariableContent` node (its `getText()` is overridden) — probably not, so variables likely migrate as `[{$name}]` without `()`.
- `html-escaping`: the claim that escaped HTML comes back as raw `<b>` in the Markdown source is inferred from `TextElementDecorator` printing decoded text; no upstream test covers it.
- `table-edge`: the trailing-`|` empty cell is certain from the code; the exact serialisation `<td />` follows from JDOM raw format (same as the tested `<dd />` in T:testDescription3).
- `heading-large--four-bangs` and `heading-anchor-ids--punctuation`: element text is certain; the exact id string is derived (it depends on `XmlUtil.extractTextFromDocument` of a nested parse).
- `plugin-error`: the doubled error message is exactly what the test asserts, but it depends on how the plugin manager reports failures.
- `acl--deny`: from `DefaultAclManager.parseAcl` skipping the first token; other AclManager implementations could differ.
- A latent bug that does NOT show: `m_plainTextBuf.append(unwindGeneralList())` (L1657) appends the string `null`, but to the builder object that `flushPlainText` has just replaced (Java evaluates the receiver first), so the text is discarded. It would only surface if the buffer were empty when a list unwinds, which normal input never produces.
- `TextFormattingRules.txt` vs code: the doc says `[this is also a link]` targets `ThisIsAlsoALink`; the code targets `This is also a link` for new pages and only falls back to the wikified form when resolving existing pages.

## Test corpus

Every example and variant above, keyed by id (JSON object; 408 inputs across 69 constructs).

```json
{
  "plain-text": "Hello!",
  "plain-text--two-words": "Hello world",
  "plain-text--exclamation-midline": "Wow! Really!",
  "soft-newline": "''This is a\ntest.''",
  "soft-newline--plain": "Line one\nLine two",
  "soft-newline--crlf": "Line one\r\nLine two",
  "paragraph": "1\n\n2\n\n3",
  "paragraph--links": "[WikiEtiquette]\r\n\r\n[Search]",
  "paragraph--leading-blank-lines": "\r\n\r\n!Testi\r\n\r\nFoo.",
  "paragraph--three-newlines": "a\n\n\nb",
  "paragraph--trailing-blank": "text\n\n",
  "paragraph--bold-across": "__This is a\n\ntest.__",
  "paragraph--crlf": "a\r\n\r\nb",
  "paragraph--before-pre": "a\n\n{{{\nb\n}}}",
  "whitespace-only-line": "a\n   \nb",
  "whitespace-only-line--tab": "a\n\t\nb",
  "bare-text-after-block": "!Hello\nThis is a test",
  "bare-text-after-block--list": "A list:\n* One\n continuing.\n* Two\n* Three\nShould be normal.",
  "bare-text-after-block--table": "|a\nbc",
  "bare-text-after-block--later-paragraph": "!H\ntext\n\nmore",
  "block-without-blank-line": "text\n* item",
  "block-without-blank-line--hr": "text\n----\nmore",
  "block-without-blank-line--table": "Testtable\n||header|cell\n\n|cell||header",
  "block-without-blank-line--dl": "text\n;a:b",
  "block-without-blank-line--heading": "text\n!H",
  "line-start-sensitivity": " !not a heading",
  "line-start-sensitivity--list": " * not a list",
  "line-start-sensitivity--hr": " ----",
  "line-start-sensitivity--table": " |a|b",
  "line-start-sensitivity--dl": " ;a:b",
  "line-start-sensitivity--pre": " {{{x}}}",
  "line-start-sensitivity--tab": "\t!x",
  "heading-small": "!Hello\nThis is a test",
  "heading-small--leading-space": "! Spaced",
  "heading-small--link": "![Hello|http://www.google.com/?p=a&c=d]",
  "heading-small--midline": "Hello!",
  "heading-small--escaped": "~!not heading",
  "heading-medium": "!!Hello, testing 1, 2, 3",
  "heading-medium--bold": "!!__Bold__ title",
  "heading-large": "!!!Hello there, how are you doing?",
  "heading-large--link": "!!![Hello]",
  "heading-large--external-link": "!!![Hello|http://www.google.com/]",
  "heading-large--four-bangs": "!!!!Four",
  "heading-anchor-ids": "!Dup\n!Dup",
  "heading-anchor-ids--punctuation": "!!What's new? (2024)",
  "heading-inside-paragraph": "a\n\nb\n!H",
  "bold": "__This is a\ntest.__",
  "bold--empty": "____",
  "bold--single-underscore": "snake_case_name",
  "bold--dunder-identifier": "call __init__ now",
  "bold--triple": "___x___",
  "bold--unclosed": "__open",
  "bold--camelcase": "__BoldHyperLink__",
  "bold--escaped": "~__not bold~__",
  "italic": "''italic''",
  "italic--empty": "''''",
  "italic--apostrophe": "don't",
  "italic--midword": "it''s",
  "italic--escaped": "~''not italic~''",
  "bold-italic-nesting": "__This ''is'' a test.__",
  "bold-italic-nesting--crossed": "__a ''b__ c''",
  "bold-italic-nesting--italic-outer": "''a __b__ c''",
  "monospace-tt": "1{{2345}}6",
  "monospace-tt--across-lines": "1{{\n2345\n}}6",
  "monospace-tt--link-inside": "1{{\n2345\n[a link]\n}}6",
  "monospace-tt--markup-inside": "{{__b__}}",
  "monospace-tt--unclosed": "{{open",
  "monospace-tt--across-paragraph": "{{a\n\nb}}",
  "monospace-tt--four-braces": "a {{{{x}}}}",
  "code-inline": "1{{{2345}}}6",
  "code-inline--after-text": "foo\n\nbar{{{2345}}}6",
  "code-inline--not-nested": "1 {{{ {{{ 2345 }}} }}} 6",
  "code-inline--markup-literal": "a {{{__not bold__ [NotLink] ''x''}}} b",
  "code-inline--html-and-entities": "a{{{<b>&amp;</b>}}}",
  "code-inline--tilde-inside": "1{{{ ~ }}}6",
  "code-inline--multiline": "x {{{\ncode\n}}} y",
  "code-inline--in-list": "* {{{x}}}",
  "code-inline--pipe-in-table": "|{{{a|b}}}|c",
  "code-block": "1\r\n{{{\r\nZippadii\r\n}}}",
  "code-block--single-line-doc-start": "{{{ <br /> }}}",
  "code-block--html": "1\n{{{ <b> }}}",
  "code-block--camelcase": "1\n{{{ CamelCase }}}",
  "code-block--double-brace-inside": "{{{\ncode.}}\n",
  "code-block--single-brace-inside": "{{{\ncode.}\n",
  "code-block--unclosed": "{{{\nno end",
  "code-block--text-after-closer": "{{{\nx\n}}} tail",
  "code-block--markup-inside": "{{{\n----\n* not list\n!not heading\n|not table\n[NotLink]\n}}}",
  "code-block--entity-inside": "{{{\n&nbsp; <b>\n}}}",
  "code-block--four-braces-doc-start": "{{{{x}}}}",
  "code-escape-closer": "1{{{{{{2345~}}}}}}6",
  "code-escape-closer--spaced": "1 {{{ {{{ 2345 ~}}} }}} 6",
  "code-escape-closer--two-braces": "1{{{ {{{2345~}} }}}6",
  "code-escape-closer--escaped-opener": "1~{{{2345}}}6",
  "stray-close-braces": "a}}b",
  "stray-close-braces--triple": "a}}}b",
  "stray-close-braces--single": "a}b",
  "stray-close-braces--escaped": "a~}}b",
  "list-unordered": "A list:\n* One\n* Two\n* Three\n",
  "list-unordered--no-space": "*item",
  "list-unordered--tab": "*\ttab",
  "list-unordered--camelcase": "*HyperLink",
  "list-unordered--bold-not-emphasis": "*bold* text",
  "list-ordered": "# One\n# Two\n# Three\n## Three.One",
  "list-ordered--empty-second-level": "A\n\n##\n\nB",
  "list-ordered--hashtag": "#hashtag",
  "list-ordered--escaped": "~#1 is not a list",
  "list-nesting": "*Item A\n**Numbered 1\n**Numbered 2\n***Numbered3\n*Item B\n",
  "list-nesting--two-levels": "*Item A\n**Numbered 1\n**Numbered 2\n*Item B\n",
  "list-nesting--empty-second-level": "A\n\n**\n\nB",
  "list-nesting--skip-level": "* a\n*** c",
  "list-mixed": "*Item A\n##Numbered 1\n##Numbered 2\n*Item B\n",
  "list-mixed--reversed": "#Item A\n**Numbered 1\n**Numbered 2\n#Item B\n",
  "list-mixed--same-level": "* bullet A\n** bullet A_1\n*# number A_1\n* bullet B\n",
  "list-mixed--same-level-2": "* bullet A\n** bullet A_1\n## number A_1\n* bullet B\n",
  "list-mixed--same-level-3": "* bullet 1\n## number 2\n** bullet 3\n## number 4\n* bullet 5\n",
  "list-mixed--same-level-4": "# number 1\n** bullet 2\n## number 3\n** bullet 4\n# number 5\n",
  "list-mixed--top-level-switch": "* a\n# b",
  "list-continuation": "A list:\n* One\n continuing.\n* Two\n* Three\n",
  "list-continuation--no-indent": "* a\nb",
  "list-continuation--tab-indent": "* a\n\tb",
  "list-termination": "* a\n\n* b",
  "list-termination--heading": "* a\n!H",
  "list-termination--table": "* item\n|a|b",
  "list-termination--then-paragraph": "* a\n\nb",
  "definition-list": ";Bar:Foo",
  "definition-list--empty-term": ";:Foo",
  "definition-list--empty-both": ";:",
  "definition-list--colon-in-def": ";Bar:Foo :-)",
  "definition-list--smileys": ";Bar:Foo :-) ;-) :*]",
  "definition-list--term-only": ";term",
  "definition-list--consecutive": ";a:b\n;c:d",
  "definition-list--smiley-line": ";-) hi",
  "definition-list--url-term": ";http://x.org:c",
  "definition-list--link-term": ";[Main]:home",
  "definition-list--next-line": ";a:b\ncontinued",
  "definition-list--midline": "a ; b : c",
  "definition-list--tilde-cannot-escape": "~;a:b",
  "hr": "----",
  "hr--long": "------",
  "hr--text-after": "----Foo",
  "hr--midline": "Bar----Foo",
  "hr--one": "-",
  "hr--two": "--",
  "hr--three": "---",
  "hr--escaped": "~----",
  "hr--then-paragraph": "----\n\ntext",
  "hr--space-between": "- - - -",
  "line-break": "1\\\\2",
  "line-break--end-of-line": "\r\n[Recent Changes]\\\\\r\n[WikiEtiquette]\r\n\r\n[Find pages|Search]\\\\\r\n[Unused pages|UnusedPages]",
  "line-break--escaped": "1~\\\\2",
  "line-break--single-backslash": "a\\b",
  "line-break--four": "a\\\\\\\\b",
  "line-break--in-pre": "{{{\na\\\\b\n}}}",
  "line-break-clear": "1\\\\\\2",
  "line-break-clear--five": "a\\\\\\\\\\b",
  "table": "|| heading || heading2 \n| Cell 1 | Cell 2 \n| Cell 3 | Cell 4\n\n",
  "table--no-spaces": "||heading||heading2\n|Cell 1| Cell 2\n| Cell 3 |Cell 4\n\n",
  "table--no-header": "|Cell 1| Cell 2\n| Cell 3 |Cell 4\n\n",
  "table--mixed-cells": "Testtable\n||header|cell\n\n|cell||header",
  "table--link-with-pipe": "|Cell 1| Cell 2\n|[Cell 3|ReallyALink]|Cell 4\n\n",
  "table--escaped-pipe": "|Cell 1| Cell~| 2\n|[Cell 3|ReallyALink]|Cell 4\n\n",
  "table--styled-cell": "|%%(foo:bar;)test%%|no test\n",
  "table--linebreak-in-cell": "|a\\\\b|c",
  "table-edge": "|a|b|",
  "table-edge--trailing-header": "||a||b||",
  "table-edge--triple-bar": "|||x",
  "table-edge--empty-cell": "|a||b",
  "table-edge--midline-bar": "a | b",
  "table-edge--two-tables": "|a|b\n\n|c|d",
  "table-edge--row-classes": "|1\n|2\n|3\n|4",
  "link-dispatch": "[Main] [http://x.org/] [JSPWiki:Main] [#1] [1] [{$pagename}] [{SET a=b}]",
  "link-page": "This should be a [hyperlink]",
  "link-page--alias": "This should be a [here|HyperLink]",
  "link-page--spaces-in-name": "This should be a [hyperlink too]",
  "link-page--untrimmed-text": "This should be a [  HyperLink  ].",
  "link-page--trimmed-alias": "[ here | HyperLink ]",
  "link-page--missing": "This should be a [HyperLinks]",
  "link-page--plural": "This should be a [HyperLinks]",
  "link-page--two-camel": "[DiscussionAboutWiki] [WikiMarkupDevelopment].",
  "link-page--space-page": "[Foo bar]",
  "link-page--many-spaces": "[Foo        bar]",
  "link-page--form3-no-attrs": "[a|b|c]",
  "link-page--across-newline": "[foo\nbar]",
  "link-page--closing-bracket-first": "[a [b] c]",
  "link-page--stray-close": "] This ] should be a HyperLink], and ThisToo.",
  "link-page-name-cleaning": "[?phobous]",
  "link-page-name-cleaning--leading-dash": "[-phobous]",
  "link-page-name-cleaning--parens": "[Brightness (apical)]",
  "link-page-name-cleaning--ampersand": "[Foo&Bar]",
  "link-page-name-cleaning--ampersand-spaced": "[Foo & Bar]",
  "link-page-name-cleaning--underscore": "Link [test_page]",
  "link-page-name-cleaning--dot": "Link [test.page]",
  "link-page-name-cleaning--leading-dot": "Link [.testpage_]",
  "link-page-name-cleaning--scandic": "Link [ÅäTest]",
  "link-page-name-cleaning--slash": "[Foo/Bar]",
  "link-text-literal": "[__bold__|Main]",
  "link-text-literal--html": "[<b>x</b>|Main]",
  "link-text-literal--pipe-escape": "[a~|b|Main]",
  "link-empty": "Empty link: []",
  "link-empty--text-no-target": "[text|]",
  "link-empty--space": "[ ]",
  "link-empty--no-text": "[|Main]",
  "link-external": "This should be a [link|http://www.regex.fi/]",
  "link-external--bare": "This should be a [http://www.regex.fi/]",
  "link-external--nofollow": "This should be a [link|http://www.regex.fi/]",
  "link-external--quote-injection": "This should be a [link|http://www.haxored.com/\" onMouseOver=\"alert('Hahhaa');\"]",
  "link-external--xss": "[http://www.host.com/du=\"> <img src=\"foobar\" onerror=\"alert(document.cookie)\"/>]",
  "link-external--mailto": "[mail me|mailto:foo@bar.com]",
  "link-external--ftp": "[ftp://ftp.example.org/f.txt]",
  "link-external--news": "[news:comp.lang.java]",
  "link-external--file": "[file:///etc/hosts]",
  "link-external--ampersand": "[Example|https://example.com/?a=1&b=2]",
  "link-external--protocol-relative": "[x|//example.com/]",
  "link-attributes": "[Acme|http://www.acme.com/|id='foo' rel='Next']",
  "link-attributes--target-blank": "[Acme|http://www.acme.com/|target='_blank']",
  "link-attributes--bad-target": "[Acme|http://www.acme.com/|target='_new']",
  "link-attributes--class-override": "[Acme|http://www.acme.com/|class='big']",
  "link-attributes--event-handler": "[Acme|http://www.acme.com/|onclick='alert(1)']",
  "link-attributes--double-quotes": "[Acme|http://www.acme.com/|title=\"x\"]",
  "link-attributes--rel-then-target": "[Acme|http://www.acme.com/|rel='Next' target='_blank']",
  "link-attributes--page-link": "[Home|Main|title='Home page']",
  "link-interwiki": "This should be a [link|JSPWiki:HyperLink]",
  "link-interwiki--bare": "This should be a [JSPWiki:HyperLink]",
  "link-interwiki--unencoded": "[Wikipedia:Main Page]",
  "link-interwiki--unknown": "[Nope:Page]",
  "link-interwiki--colon-in-title": "[Note: see this]",
  "link-interwiki--relative": "[Edit:Main]",
  "link-interwiki--image": "[JSPWiki:logo.png]",
  "link-section": "This should be a [here|HyperLink#heading]",
  "link-section--no-alias": "This should be a [HyperLink#heading]",
  "link-section--multiword": "!Heading Too\r\nThis should be a [HyperLink#heading too]",
  "link-section--non-ascii": "This should be a [HyperLink#headingwithnonASCIIZoltán]",
  "link-section--same-page": "[#heading]",
  "link-section--missing-page": "[NoSuchPage#x]",
  "footnote-ref": "Footnote[1]",
  "footnote-ref--named": "this refers to the same footnote[Footnote number 1|1]",
  "footnote-ref--negative": "[-5]",
  "footnote-ref--decimal": "[1.5]",
  "footnote-ref--padded": "[ 1 ]",
  "footnote-anchor": "[#2356] Footnote.",
  "footnote-anchor--html-escaped": "This should be a [#1 <strong>bold</strong>]",
  "footnote-anchor--html-allowed": "This should be a [#1 <b>bold</b>]",
  "footnote-anchor--named": "[The other footnote|#2] The other footnote.",
  "footnote-anchor--word": "[#note]",
  "link-attachment": "This should be an [attachment link|Test/TestAtt.txt]",
  "link-attachment--gappy-name": "[Test page/TestAtt.txt]",
  "link-attachment--relative": "[TestAtt.txt]",
  "link-attachment--image": "[Test/pic.png]",
  "link-attachment--missing": "[Test/missing.txt]",
  "inline-image": "Link [test|http://www.ecyrd.com/test.png]",
  "inline-image--not-image": "Link [test|http://www.ecyrd.com/test.ppm]",
  "inline-image--site-pattern": "Link [test|http://images.com/testi]",
  "inline-image--jpg": "Link [test|http://foobar.jpg]",
  "inline-image--no-text": "Link [http://foobar.jpg]",
  "inline-image--uppercase-ext": "[http://x.org/A.PNG]",
  "inline-image--query": "[http://x.org/a.png?w=2]",
  "inline-image--attrs-ignored": "[pic|http://x.org/a.png|class='x']",
  "inline-image--gif": "[http://x.org/a.gif]",
  "image-link": "Link [http://link.to/|http://foobar.jpg]",
  "image-link--page": "Link [SandBox|http://foobar.jpg]",
  "image-link--missing-page": "[NoSuchPage|http://x.org/a.png]",
  "camelcase": "This should be a HyperLink.",
  "camelcase--missing": "This should be a HyperLink.",
  "camelcase--lower-prefix": "This should be a nonHyperLink.",
  "camelcase--two": "This should be a HyperLink, and ThisToo.",
  "camelcase--mixed-with-bracket": "This should be a [HyperLink], and ThisToo.",
  "camelcase--first-and-last": "HyperLink, and ThisToo",
  "camelcase--punctuation": "Punctuations: HyperLink,ThisToo.",
  "camelcase--sentence-end": "Test. Punctuation. HyperLink.",
  "camelcase--italic": "''ItalicHyperLink''",
  "camelcase--bold-in-sentence": "Let's see, if a bold __HyperLink__ is correct?",
  "camelcase--scandic": "Onko tämä hyperlinkki: ÄitiSyöÖljyä?",
  "camelcase--acronym": "HTML is not a WikiWord",
  "camelcase--digit": "Web2Go",
  "camelcase--mc": "McDonald",
  "camelcase-escape": "This should not be a ~HyperLink.",
  "camelcase-escape--start": "~HyperLinks should not be matched.",
  "camelcase-escape--mid": "The page ~ASamplePage is not a hyperlink.",
  "camelcase-escape--quoted": "The page \"~ASamplePage\" is not a hyperlink.",
  "camelcase-escape--double-bracket": "This should not be a [[HyperLink]",
  "bare-url": "This should be a link: http://www.foo.bar/ANewHope/.  Is it?",
  "bare-url--alone": "http://www.foo.bar/ANewHope/",
  "bare-url--mailto": "mailto:foo@bar.com",
  "bare-url--parens": "This should be a link: (http://www.foo.bar/ANewHope/)  Is it?",
  "bare-url--end-of-line": "This should be a link: http://www.foo.bar/ANewHope/\nIs it?",
  "bare-url--markup-inside": "This should not be a link: http://''some.server''/wiki//test/Wiki.jsp\nIs it?",
  "bare-url--query": "http://www.foo.bar/ANewHope?q=foobar&gobble=bobble+gnoo",
  "bare-url--tilde-path": "http://www.foo.bar/~ANewHope/",
  "bare-url--percent": "http://www.foo.bar/%7EANewHope/",
  "bare-url--port": "http://host:8080/x",
  "bare-url--comma": "See http://x.org/a,b",
  "bare-url--image": "https://example.com/a.png",
  "bare-url--escaped": "~http://example.com/",
  "bare-url--ftp": "ftp://example.com/",
  "double-bracket-escape": "[[HyperLink], and this [[Neither].",
  "double-bracket-escape--four": "This should not be a [[[[HyperLink]",
  "double-bracket-escape--plugin": "There is [[{NoPlugin}] here.",
  "double-bracket-escape--at-end": "What if this is the last char [[",
  "double-bracket-escape--tilde": "~[NotALink]",
  "unterminated-bracket": "What if this is the last char [",
  "unterminated-bracket--rest-of-page": "a [b\n\n__c__",
  "unterminated-bracket--plugin": "Test [{INSERT SamplePlugin\n\na+b{}\nGlob.\n}",
  "tilde-escape": "~__not bold~__",
  "tilde-escape--italic": "~''x~''",
  "tilde-escape--tt": "~{{x~}}",
  "tilde-escape--list": "~* not a list",
  "tilde-escape--heading": "~!!not a heading",
  "tilde-escape--percent": "~%%foo test~%%\n",
  "tilde-escape--tilde": "a~~b",
  "tilde-escape--tilde-run": "~~~~",
  "tilde-escape--other-char": "~x",
  "tilde-escape--close-bracket": "~] and ~}",
  "tilde-escape--backslashes": "~\\\\\\",
  "tilde-space": "H2%%sub 2%%~ O",
  "tilde-space--join": "a~ b",
  "tilde-space--escape-dl": "~ ;a:b",
  "tilde-space--escape-heading": "~ !x",
  "plugin": "[{INSERT org.apache.wiki.plugin.SamplePlugin WHERE text=test}]",
  "plugin--short": "[{SamplePlugin text=test}]",
  "plugin--insert-short-name": "[{INSERT SamplePlugin WHERE text=test}]",
  "plugin--two-on-line": "[{INSERT SamplePlugin WHERE text=test}] [{INSERT SamplePlugin WHERE text=test2}]",
  "plugin--quoted-arg": "[{INSERT SamplePlugin WHERE text='test me now'}]",
  "plugin--escaped-quotes": "[{INSERT SamplePlugin WHERE text='test \\'me too\\' now'}]",
  "plugin--html-output": "[{INSERT org.apache.wiki.plugin.SamplePlugin WHERE text='<b>Foo</b>'}]",
  "plugin--output-not-wiki": "[{INSERT SamplePlugin WHERE text=PageContent}]",
  "plugin--arg-not-wiki": "[{INSERT SamplePlugin WHERE text='----'}]",
  "plugin--bracket-in-arg": "Test [{INSERT SamplePlugin text=']'}]",
  "plugin--brackets-in-arg": "Test [{INSERT SamplePlugin text='a[]+b'}]",
  "plugin--brace-in-arg": "Test [{INSERT SamplePlugin text='}'}]",
  "plugin--inline-in-text": "Today: [{INSERT JavaScriptPlugin}] ''day''.",
  "plugin--then-paragraph": "[{Counter}]\n\n__File type sniffing__ is a way of identifying the content type of a document.\n\nIn UNIX, the file(1) command can be used.",
  "plugin--toc": "[{TableOfContents}]",
  "plugin-body": "Test [{INSERT SamplePlugin\ntext=PageContent\n\n123\n456\n}]",
  "plugin-body--multiline-args": "Test [{INSERT SamplePlugin WHERE\n text=PageContent}]",
  "plugin-body--extra-blank": "Test [{INSERT SamplePlugin\ntext=PageContent\n\n\n123\n456\n}]",
  "plugin-body--no-args": "Test [{INSERT SamplePlugin\n\n123\n456\n}]",
  "plugin-body--trailing-space": "Test [{INSERT SamplePlugin \n\n123\n456\n}]",
  "plugin-body--brackets": "Test [{INSERT SamplePlugin\n\na[]+b\n}]",
  "plugin-body--braces": "Test [{INSERT SamplePlugin\n\na[]+b{}\nGlob.\n}]",
  "plugin-body--double-brace-end": "Test [{INSERT SamplePlugin\n\na[]+b{}\nGlob.\n}}]",
  "plugin-body--nested": "Test [{INSERT SamplePlugin\n\n[{SamplePlugin}]\nGlob.\n}}]",
  "plugin-body--nested-variable": "[{SET foo='bar'}]Test [{INSERT SamplePlugin\n\n[{SamplePlugin text='[{$foo}]'}]\nGlob.\n}}]",
  "plugin-error": "Test [{SamplePlugino foo='bar'}]",
  "variable": "[{$pagename}]",
  "variable--encoding": "[{$encoding}]\n\n__File type sniffing__ is a way of identifying the content type of a document.\n\nIn UNIX, the file(1) command can be used.",
  "variable--applicationname": "[{$applicationname}]",
  "variable--unknown": "[{$nosuchvar}]",
  "variable--with-ref": "[{$pagename}|Other]",
  "variable--escaped-value": "Foobar.[{SET name='<b>danger</b>'}] [{$name}]",
  "metadata-set": "Foobar.[{SET name=foo}]",
  "metadata-set--spaces": "Foobar.[{SET name = foo}]",
  "metadata-set--unquoted-spaces": "Foobar.[{SET name= Janne Jalkanen}]",
  "metadata-set--variable-ref": "Foobar.[{SET name='Janne Jalkanen'}][{SET too='{$name}'}]",
  "metadata-set--then-paragraph": "[{SET foo=bar}]\n\n__File type sniffing__ is a way of identifying the content type of a document.\n\nIn UNIX, the file(1) command can be used.",
  "metadata-set--invalid": "[{SET foo}]",
  "metadata-set--prefix-quirk": "[{SETTINGS x=y}]",
  "metadata-set--alias": "[{SET alias='Main'}]",
  "acl": "[{ALLOW view Admin}]",
  "acl--multiple": "[{ALLOW edit Janne,Admin}]",
  "acl--deny": "[{DENY view Guest}]",
  "acl--invalid": "[{ALLOW}]",
  "style-span": "%%foo test%%\n",
  "style-span--css": "%%(foo:bar;)test%%\n",
  "style-span--after-text": "Johan %%(foo:bar;)test%%\n",
  "style-span--slash-close": "Johan %%(foo:bar;)test/%\n",
  "style-span--nested-parens": "Johan %%(color: rgb(1,2,3);)test%%\n",
  "style-span--two-spaces": "%%foo  two%%",
  "style-span--class-and-css": "%%zoo(color:red) x%%",
  "style-span--multi-class": "%%a.b c%%",
  "style-span--nested": "%%a x %%b y%% z%%",
  "style-span--multiline": "%%foo a\nb%%",
  "style-span--non-ascii-class": "%%café x%%",
  "style-span--punct-class": "%%a:b#c x%%",
  "style-span--close-then-letter": "H2%%sub 2%%O",
  "style-span--slash-close-then-letter": "%%(color:red)a/%b",
  "style-span--class-swallows-closer": "%%foo%% text",
  "style-div": "%%foo\ntest\n%%\n",
  "style-div--two-classes": "%%foo.bar\ntest\n%%\n",
  "style-div--css": "%%(foo:bar;)\ntest\n%%\n",
  "style-div--class-css": "%%zoo(foo:bar;)\ntest\n%%\n",
  "style-div--classes-css": "%%zoo1.zoo2(foo:bar;)\ntest\n%%\n",
  "style-div--paragraphs-inside": "%%information\nline 1\n\nline 2\n%%",
  "style-div--nested": "%%outer\n%%inner\nx\n%%\n%%",
  "style-div--slash-close": "%%foo\ntest\n/%\n",
  "style-div--unclosed": "%%foo\ntext",
  "style-div--trailing-space": "%%foo   \ntext\n%%",
  "style-close-stray": "100%% sure",
  "style-close-stray--single-percent": "50% off",
  "style-close-stray--slash-percent": "a/%b",
  "style-close-stray--digit-after": "%%1abc x%%",
  "style-javascript": "%%(visibility: hidden; background-image:url(javascript:alert('X')))%%\nTEST",
  "style-javascript--entity-obfuscated": "%%(background:url(&#106;avascript:alert(1)))x%%",
  "html-escaping": "<b>Test</b>",
  "html-escaping--p": "<p>",
  "html-escaping--comment": "<!-- hidden -->",
  "html-escaping--quotes": "a \"q\" 'q'",
  "html-escaping--script": "<script>alert(1)</script>",
  "html-escaping--comparison": "a > b < c",
  "entities": "& &darr; foo&nbsp;bar &nbsp;&quot; &#2020;&",
  "entities--apos": "Janne&apos;s test",
  "entities--named": "&Auml;",
  "entities--hex": "&#x20AC;",
  "entities--bare-ampersand": "AT&T",
  "entities--bogus": "&bogus;",
  "entities--double-ampersand": "a && b",
  "typography-none": "It's -- \"quoted\" (c) ... 1/2",
  "control-characters": "Test \u001d foo",
  "punctuation-literals": "a: b / c % d ] e } f"
}
```
