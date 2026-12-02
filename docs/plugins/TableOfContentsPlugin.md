---
name: TableOfContentsPlugin
description: JSPWiki-compatible table of contents built from the page headings
dateModified: '2026-12-02'
category: plugins
code: src/plugins/TableOfContentsPlugin.ts
---

# TableOfContentsPlugin

Renders a nested list of links to the headings of the page it is placed on.

## Usage

```wiki
[{TableOfContents}]
[{TableOfContents max='2' title='Contents'}]
```

## Parameters

| Parameter | Default | Meaning                                |
| --------- | ------- | -------------------------------------- |
| `max`     | `6`     | Deepest heading level to list (1 to 6) |
| `title`   | none    | Heading shown above the list           |

## Behaviour

- Reads the page as the viewer; a page the viewer may not read gets no list.
- Lists ATX headings (`#` to `######`) and setext headings (a line over `===` or `---`), and skips fenced code blocks.
- Limit: a setext heading is recognised only when its text is one line after a blank line; a multi-line paragraph over `---` is not listed.
- Limit: indented headings, headings inside a blockquote or a list item are not listed, so ids of later headings with the same text may differ from the rendered page.
- Heading text is reduced to plain text as the renderer does, so link, code and emphasis markup is not shown or slugged.
- Reads the saved page, so a preview of unsaved edits shows the old headings.
- Links use the same heading ids the renderer adds, so each entry jumps to its heading.
- Renders nothing when the page has no headings.
- Lists at most 1000 headings; any after the 1000th (within the `max` depth) are dropped without notice.

## See Also

- `src/utils/SectionUtils.ts` — `headingSlug`, the id rule shared with the renderer
