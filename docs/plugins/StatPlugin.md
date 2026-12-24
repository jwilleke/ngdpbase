---
name: StatPlugin
description: 'Shows one number with a label: a literal value, or a count of pages found by tag, category or where'
dateModified: '2026-12-24'
category: plugins
code: src/plugins/StatPlugin.ts
---

# StatPlugin

Shows one number with a label. The number is a literal `value`, or the count of the pages a page query finds. Put it inside a [WidgetPlugin](WidgetPlugin.md) for a card.

## Usage

```wiki
[{Stat label='Open issues' where='status=open'}]
[{Stat label='Pages tagged ops' tag='ops'}]
[{Stat label='Uptime' value='99.9%'}]
```

## Parameters

| Parameter | Description |
|---|---|
| `value` | The number or text to show. A whole number gets thousands separators. Use this or a page query, not both |
| `label` | Muted text under the number |
| `tag` | Count pages with any of these keywords (comma list; user keywords, system keywords or `tags`) |
| `category` | Count pages whose `category` or `system-category` is any of these (comma list) |
| `where` | Count pages whose frontmatter matches every clause: `where='status=open, author=jim'`. A field that holds a list matches when one element does |

`tag`, `category` and `where` combine: a page must match all that are given. Matching ignores case. The count covers only the pages the reader may open, so two readers can see different numbers.

## See Also

- [ListPlugin](ListPlugin.md) and [DataTablePlugin](DataTablePlugin.md), which use the same page query
