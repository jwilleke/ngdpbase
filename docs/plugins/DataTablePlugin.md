---
name: DataTablePlugin
description: 'Shows a table: rows of cells between [{DataTable}] and [{/DataTable}], or pages found by tag, category or where'
dateModified: '2026-12-24'
category: plugins
code: src/plugins/DataTablePlugin.ts
---

# DataTablePlugin

Shows a sortable table, from lines you write or from a page query. Put it inside a [WidgetPlugin](WidgetPlugin.md) for a card.

It is `DataTable` and not `Table` because `[{Table}]` is the JSPWiki marker that turns on `#` row numbering ([TablePlugin](TablePlugin.md)). That marker is unchanged.

## Usage

Inline rows. The first line is the header; cells split on `|` except inside `[...]`, so a `[text|Page]` link stays whole. A pasted Markdown table works:

```wiki
[{DataTable}]
Name | Role
Jim | manager
[Gus|Gus Willecke] | reviewer
[{/DataTable}]
```

A page query:

```wiki
[{DataTable tag='ops' columns='title:Page, author, status:State, modified' sort='modified-desc'}]
```

## Parameters

| Parameter | Default | Description |
|---|---|---|
| `tag`, `category`, `where` | none | The page query, as in [StatPlugin](StatPlugin.md). Give rows or a query, not both |
| `columns` | `title,modified` | Comma list for a query. Each is `title` (a link), `modified`, `created`, `author`, `category`, `tags`, or the name of a frontmatter field, with a header as `key:Header`. Ignored for inline rows |
| `sort` | `title` | `title`, `modified` or `created`, with `-asc` or `-desc` |
| `limit` | `50` | Most rows to show, with a "Showing 10 of 41" note when it cut some |
| `empty` | `Nothing to show.` | Text when there are no rows |

A query lists only the pages the reader may open. A column never shows a field whose name holds `acl`, `audience`, `password`, `secret`, `token`, `credential`, `permission`, `access`, `allow`, `deny`, `encrypt` or `signature`; naming one is an error. The table is the shared one from `formatAsTable`, so readers can click a header to sort.

## See Also

- [ListPlugin](ListPlugin.md), the same sources as a list
