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
- Lists ATX headings (`#` to `######`) and skips fenced code blocks.
- Links use the same heading ids the renderer adds, so each entry jumps to its heading.
- Renders nothing when the page has no headings.

## See Also

- `src/utils/SectionUtils.ts` — `headingSlug`, the id rule shared with the renderer
