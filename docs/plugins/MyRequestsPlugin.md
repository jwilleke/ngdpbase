---
name: MyRequestsPlugin
description: Lists the requests the viewer filed, and defines the parameters shared with MyQueuePlugin
dateModified: '2026-12-31'
category: plugins
code: src/plugins/MyRequestsPlugin.ts
relatedModules: ["MyQueuePlugin", "RequestManager", "PluginManager"]
version: "1.0.0"
---

# MyRequestsPlugin

`[{MyRequests}]` lists the requests the signed-in viewer filed ([#3030](https://github.com/jwilleke/ngdpbase/issues/3030)). Each item links to `/requests/:id`, where the viewer reads the request, replies or withdraws it. Signed-out visitors, and every visitor on a site where requests are off, get an empty string.

## Parameters

Both `[{MyRequests}]` and [`[{MyQueue}]`](MyQueuePlugin.md) take these parameters. None of them widens what the viewer may see.

| Parameter | Default | Description |
| --- | --- | --- |
| `status` | `open` | `open` (every request that is not finished, including `approved` and `resolved`), `all`, or one or more comma-separated statuses: `new`, `assigned`, `in-progress`, `waiting-on-requester`, `resolved`, `closed`, `approved`, `rejected`, `withdrawn` |
| `priority` | any | One or more comma-separated HL7 FHIR priorities: `routine`, `urgent`, `asap`, `stat` |
| `sla` | `any` | `overdue`, `escalated`, `due-soon` (due within 24 hours) or `any` |
| `kind` | any | One or more comma-separated request kinds, such as `maintenance.repair` |
| `max` | `25` | Most items shown; `0` shows every match. Applied after filtering and sorting. `count` and `stats` ignore it |
| `sort` | none for MyRequests; `due` for MyQueue | `due` (earliest first, requests without a due time last) or `priority` (highest first, then due time). Without it, MyRequests shows the newest first |
| `format` | `list` | `list`, `table`, `count`, or `stats` (summary cards for overdue, due soon, escalated and open requests; a card opens the matching list on the same page) |

An unknown value renders a short error message.

## Examples

```wiki
[{MyRequests status='all'}]
[{MyRequests status='approved,resolved' format='table'}]
[{MyQueue priority='urgent,stat' sort='priority' max='10'}]
[{MyQueue format='stats'}]
```

## Implementation

`renderPersonalRequests` renders both plugins. It declares `RequestManager` and `Clock` before reading, and calls `RequestManager.listPersonal` with `context.userContext`. See [RequestManager](../managers/RequestManager.md#requester-and-queue-views). The plugin is not compatible with JSPWiki.
