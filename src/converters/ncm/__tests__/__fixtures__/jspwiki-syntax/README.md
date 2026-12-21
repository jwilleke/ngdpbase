# JSPWiki syntax corpus and inventories

Source data for the JSPWiki conversion corpus test (#1340), built on 2026-09-12 from Apache JSPWiki's parser and the Haddock template.

- `core-corpus.json`: 408 core inputs, `{id: source}`. Built from `JSPWikiMarkupParser.java` and `JSPWikiMarkupParserTest.java`.
- `haddock-corpus.json`: 361 Haddock style inputs, `{id: source}`. Built from `Wiki.Behaviors.js`, the behaviors and the LESS files.
- `jspwiki-core-inventory.md`, `haddock-styles-inventory.md`: every construct, with its Apache file/line (`L<n>`) or test method (`T:<method>`).
- `core-verdicts.md`, `haddock-classify.md`: how each construct was classified.
- `core-render.json`, `haddock-render.json`: each input and the HTML the NCM funnel rendered on 2026-09-12.
- `probe-render.ts.txt`: the harness (a `.txt` so `tsc` and eslint skip it; save it as `.ts` to run it) that produced the `*-render.json` files. It needs a signed-in Playwright session and `BASE_URL`. It is not built or run by the test suite.

Slice 2 of #1340 loads the two corpus files into `../jspwikiCorpus.ts`.
