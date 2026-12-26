---
name: NotificationsPlugin
description: The viewer's notices, or every notice for an administrator, filtered by status and paginated on the server.
dateModified: '2026-12-26'
category: plugins
code: src/plugins/NotificationsPlugin.ts
---

# NotificationsPlugin

One list of notices behind both `/my/notifications` and `/admin/notifications`. It also runs on a wiki page.

__Version:__ 1.0.0  
__Issue:__ #3059

## Usage

```wiki
[{Notifications}]
[{Notifications scope=all status=all}]
```

## Parameters

| Parameter | Default | Meaning |
| --- | --- | --- |
| `scope` | `mine` | `mine` or `all`. `all` is answered as `mine` for anyone without admin access, whether it came from the parameter or the query string. |
| `status` | `active` | `active`, `expired`, `resolved` or `all`. `?status=` overrides it. |
| `page` | `1` | 1-based. `?page=` overrides it. |
| `pageSize` | `25` | Notices per page, capped by `NotificationManager`. |
| `showStats` | `true` | The coloured boxes. Each is a server-side status filter, so a page count never disagrees with the list. |
| `showClearAll` | `false` | The Clear All Active button, for administrators, under `status=active` only. |
| `autoRefresh` | `false` | Reload every 30 seconds, except while a box is ticked. |

## Behaviour

The plugin reads through `NotificationManager.queryNotifications` for the viewer's own subject. It changes nothing: its Dismiss, Dismiss selected and Clear All Active forms post to routes, which check the permission and the CSRF token. With no CSRF token in the context the list is read-only. Every field is escaped.

## Routes it posts to

| Method | Path | Permission |
| --- | --- | --- |
| POST | `/my/notifications/:id/dismiss` | `profile-manage`, own notices only |
| POST | `/my/notifications/dismiss-selected` | `profile-manage`, own notices only |
| POST | `/admin/notifications/:id/dismiss` | `admin-system` |
| POST | `/admin/notifications/dismiss-selected` | `admin-system` |
| POST | `/admin/notifications/clear-all` | `admin-system` |

Each accepts a `returnTo` field. It is checked by `safeReturnTo`, so only a local path is followed; anything else falls back to the list.
