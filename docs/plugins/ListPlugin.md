---
name: ListPlugin
description: 'Shows rows: Markdown lines between [{List}] and [{/List}], or pages found by tag, category or where'
dateModified: '2026-12-24'
category: plugins
code: src/plugins/ListPlugin.ts
---

# ListPlugin

Shows rows, from lines you write or from a page query. Put it inside a [WidgetPlugin](WidgetPlugin.md) for a card.

## Usage

Inline rows, one Markdown line each. A leading `-` or `*` is dropped, and links and plugin calls work:

```wiki
[{List}]
- Order the [servers|Hardware Plan]
- Renew the domain
[{/List}]
```

A page query:

```wiki
[{List tag='ops' sort='modified-desc' limit='10'}]
[{List category='Notes' where='status=open'}]
```

## Parameters

| Parameter | Default | Description |
|---|---|---|
| `tag`, `category`, `where` | none | The page query, as in [StatPlugin](StatPlugin.md). Give rows or a query, not both |
| `sort` | `title` | `title`, `modified` or `created`, with `-asc` or `-desc` (`modified-desc` is newest first) |
| `limit` | `50` | Most rows to show. The list says "Showing 10 of 41" when it cut some |
| `empty` | `Nothing to show.` | Text when there are no rows |

A query lists only the pages the reader may open: it starts from the same list [IndexPlugin](IndexPlugin.md) uses.

## See Also

- [DataTablePlugin](DataTablePlugin.md), the same sources as a table
