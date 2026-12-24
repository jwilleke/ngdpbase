---
name: WidgetPlugin
description: 'Frames a body as one card with a title, icon, hint and badge, as [{Widget title="..."}]body[{/Widget}]'
dateModified: '2026-12-24'
category: plugins
code: src/plugins/WidgetPlugin.ts
---

# WidgetPlugin

Frames its body as one card. The body can hold Markdown, links and other plugin calls; it is rendered through the parser, so they all work. The header is `views/_card-summary.ejs`, the one the admin cards use, and the card takes its look from the existing card classes: no per-widget CSS.

## Usage

```wiki
[{Widget title='Pages' icon='fa-file' hint='in this site'}]
Some **Markdown** and a plugin call:

[{TotalPages}]
[{/Widget}]
```

## Parameters

| Parameter | Default | Description |
|---|---|---|
| `title` | none | Text of the card header |
| `icon` | `fa-th-large` | A Font Awesome name such as `fa-key`. Only `fa-` followed by letters, digits and hyphens is accepted; anything else falls back to the default |
| `hint` | none | Muted text after the title |
| `badge` | none | Text pushed to the right of the header |
| `collapsible` | `true` | `false`, `0` or `no` makes a card that cannot be closed: a plain header line, no `<details>` |
| `collapsed` | `false` | `true`, `1` or `yes` shows the card closed. Ignored when `collapsible` is off |

## Error boundary

A plugin that throws inside the body prints `Plugin 'X' error: message` where it stood. A Widget replaces that text with "could not be read", wherever it sits in the body (bare, inside a paragraph or list item, beside output that worked), and keeps the rest of the body. The raw message never reaches the reader. The error is still logged by PluginManager.

## See Also

- [TabsPlugin](TabsPlugin.md), the other body plugin
