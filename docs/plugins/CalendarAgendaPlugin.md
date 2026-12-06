---
name: "CalendarAgendaPlugin"
description: "The next days' events from named calendars, for signed-in viewers — requires the calendar add-on"
dateModified: "2026-12-06"
category: "plugins"
code: addons/calendar/plugins/CalendarAgendaPlugin.ts
relatedModules: ["AddonsManager", "CalendarDataManager"]
version: "1.0.0"
addon: "calendar"
---

# CalendarAgendaPlugin

Lists the next days' events from the calendars you name, earliest first, each with a source line ("From the Events Calendar"), then "See all" links to the calendars and, for those who may add events, "Add an event" links.

```text
[{CalendarAgenda calendarId='association-events,clubhouse' days='7' max='5'}]
```

## Parameters

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `calendarId` | string | *(none)* | Comma-separated calendar ids. |
| `days` | number | `7` | Calendar days from today, today included: an event that starts at midnight after the last day is not listed. An event still going on counts; one that has ended does not. |
| `max` | number | `5` | Most events listed, across all the calendars. |

Per calendar, in the add-on's configuration: `label` (default: the id in words) gives "From the &lt;label&gt; Calendar"; `page` (default `Calendar`) is the wiki page the links go to. "Add an event" links to `#add-event` on that page, where the calendar's add-event form is placed.

## Who sees what

- A signed-out viewer gets nothing.
- A calendar the viewer may not read under its `visibility` setting contributes no events, source line or link.
- "Add an event" shows only for a `managed` calendar whose manage permission the viewer holds.
- A reservation, or any event whose class is `CONFIDENTIAL`, is listed as taken time ("Reserved"). Only a holder of `calendar-manage` sees its title, and nobody sees its description, place, link or private details.
- With nothing to list, one plain line says so.

## Caching

A page with the plugin re-renders when an event is added, changed or deleted, and at most a minute after the day changes.
