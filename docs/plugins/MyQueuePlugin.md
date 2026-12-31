---
name: MyQueuePlugin
description: Lists the requests waiting on the viewer — assigned, routed to their group, or escalated to them
dateModified: '2026-12-31'
category: plugins
code: src/plugins/MyQueuePlugin.ts
relatedModules: ["MyRequestsPlugin", "RequestManager", "PluginManager"]
version: "1.0.0"
---

# MyQueuePlugin

`[{MyQueue}]` lists the requests waiting on the signed-in viewer ([#3030](https://github.com/jwilleke/ngdpbase/issues/3030)): assigned to them, routed to a permission group they hold, sent to their account email as an email group, or escalated to them. The viewer must also hold each request's decide permission.

It takes the same parameters and renders the same way as [MyRequestsPlugin](MyRequestsPlugin.md), whose `renderPersonalRequests` it shares. By default it shows open requests, earliest due first. Each item links to `/requests/:id`.

```wiki
[{MyQueue sla='overdue' format='table'}]
[{MyQueue format='count'}]
```
