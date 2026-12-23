# Calendar Add-on — REST API Reference

Base path: `/api/calendar`

All JSON requests must include `Content-Type: application/json`.
Authentication uses the ngdpbase session cookie (same as the wiki UI).

---

## Events

### GET /api/calendar/events

Return events as a FullCalendar-compatible JSON array.

__Auth__: none for `public` calendars. A `url` stored before the address rule (see POST) is left out of each event returned, and the event is kept. Events of an `authenticated` calendar are returned to holders of `calendar-read` (every signed-in account), and events of a `private` calendar to holders of `calendar-manage`. Events of a calendar the caller may not see are left out of the list, whatever `calendarId` asks for.

#### Query parameters

| Param | Description |
|-------|-------------|
| `calendarId` | Filter to a single calendar |
| `start` | ISO 8601 range start (FullCalendar passes this automatically) |
| `end` | ISO 8601 range end |

__Privacy__: `_private` blocks are stripped for callers who are not the event's
requester and do not hold `admin` or `clubhouse-manager`.

__Response__ `200 OK`

```json
[
  {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "title": "Annual BBQ",
    "start": "2026-07-04T12:00:00",
    "end":   "2026-07-04T15:00:00",
    "extendedProps": {
      "calendarId":  "events",
      "description": "Annual summer BBQ",
      "status":      "CONFIRMED"
    }
  }
]
```

---

### POST /api/calendar/events

Create a new event on a `managed` calendar.

__Auth__: the permission the event's calendar names in its `manage-permission` setting, `calendar-manage` when it names none (an event with no `calendarId` goes to the `default` calendar). A permission the site has not declared is refused for everyone. A body with a `_private` block also needs `calendar-manage`, whatever the calendar names.

#### Request body

| Field | Required | Description |
|-------|----------|-------------|
| `calendarId` | no | Target calendar ID, text (default: `default`). Anything that is not text is refused with `400` |
| `title` | yes | Event title |
| `start` | yes | A date or ISO 8601 datetime the calendar can read (`2026-12-01`, `2026-12-01T10:00:00`): any text JavaScript's `Date` reads, in the years 0 to 9999 (read in UTC, as the `.ics` feed writes it). Anything else, a year outside that range included, is refused with `400`. With no `end`, the `.ics` feed ends the event an hour after its start, so a `start` in the last hour of the year 9999 needs an `end` |
| `end` | no | Same rule as `start` when sent; leave it out for none |
| `allDay` | no | boolean |
| `description` | no | Free text |
| `location` | no | Venue |
| `color` | no | CSS colour string |
| `status` | no | `CONFIRMED` `TENTATIVE` `CANCELLED` (default: `CONFIRMED`) |
| `url` | no | Link opened on event click. Must be empty, a relative address (`/wiki/Page`, `#top`), a protocol-relative one (`//host/page`, which takes the page's own http or https), or start with `http:`, `https:` or `mailto:` (any case); anything else, and anything with a control character such as a tab or newline, is refused with `400`. A relative address with a colon before its first slash, such as `Page:Name`, reads as a scheme and is refused: write `./Page:Name`. `null` is refused too; send `""` to clear a url |
| `organizer` | no | Text: an email address or a display name. A line break, NUL or other control character is refused with `400`, because the value is written into the `.ics` feed, where a display name is written as a quoted string (its double quotes dropped) |

__Response__ `201 Created` — full `FullCalendarEvent` object. A `url` stored before the rule above existed is left out of every event the API returns (list, single, search and the `.ics` feed); the event itself is kept.

#### Errors

| Code | Reason |
|------|--------|
| `401` | Not authenticated |
| `403` | Missing the permission the calendar names (or `calendar-manage`, for a body with a `_private` block) |
| `400` | Missing `title` or `start`, a `start` or `end` that is not a date or is outside the years 0 to 9999, an `end` that is `""` or `null`, a `calendarId` that is not text, a `url` that is not allowed, or an `organizer` that is not text or holds a control character |

---

### GET /api/calendar/events/search

Keyword search across event titles and descriptions.

__Auth__: none for `public` calendars. Results are limited to the calendars the caller may see, as for the list endpoint. A `url` stored before the address rule (see POST) is left out of each result, and the event is kept.

#### Query parameters

| Param | Description |
|-------|-------------|
| `q` | Search string (case-insensitive) |
| `calendarId` | Optional calendar filter |

__Response__ `200 OK` — array of `FullCalendarEvent`.

---

### GET /api/calendar/events/:id

Return a single event by UUID.

__Auth__: same visibility rules as the list endpoint.

__Response__ `200 OK` — single `FullCalendarEvent`. A `url` stored before the address rule (see POST) is left out, and the event is kept.

__Errors__: `404` if not found, or if the event's calendar is not visible to the caller (an `authenticated` calendar to a caller without `calendar-read`, a `private` one or one the configuration does not name without `calendar-manage`, and a disabled one to anyone).

---

### PUT /api/calendar/events/:id

Partial update of an existing event. Send only the fields to change.
`id`, `created`, and `dtstamp` are protected and ignored in the patch.

__Auth__: the permission the event's calendar names in its `manage-permission` setting, `calendar-manage` when it names none. A patch that changes `calendarId` needs the permission of both calendars.

__Response__ `200 OK` — updated `FullCalendarEvent`.

__Errors__: `400` if `calendarId` is not text, `url` is not allowed, `start` or `end` is not a date or is outside the years 0 to 9999 (an `end` of `""` or `null` is refused too: to change an end, send a date, and the same date rules as create apply), or `organizer` is not text or holds a control character (same rules as create; send `url: ""` to clear a url, `null` is refused), `401`, `403`, `404`, `409` if the event was moved by another request while the check ran.

---

### DELETE /api/calendar/events/:id

Delete an event.

__Auth__: the permission the event's calendar names in its `manage-permission` setting, `calendar-manage` when it names none.

__Response__ `204 No Content`

__Errors__: `401`, `403`, `404`, `409` if the event was moved by another request while the check ran.

---

## Reservations

### POST /api/calendar/reservations

Submit a reservation request. The target calendar must have `workflow: reservation`.
Events are stored as `CLASS: CONFIDENTIAL` and are invisible in the public feed.
Email notifications are sent to the requester and the manager.

__Auth__: authenticated (any logged-in user)

#### Request body

| Field | Required | Description |
|-------|----------|-------------|
| `calendarId` | yes | Must be a `reservation`-workflow calendar |
| `title` | yes | Description of the reservation |
| `start` | yes | ISO 8601 datetime |
| `end` | yes | ISO 8601 datetime |
| `description` | no | Additional details |
| `location` | no | Specific area / room |
| `notes` | no | Notes to the manager (stored in `_private`) |

__Response__ `201 Created` — `FullCalendarEvent` with `_private` visible to the requester.

#### Errors

| Code | Reason |
|------|--------|
| `400` | Missing required field, or calendar does not accept reservations |
| `401` | Not authenticated |
| `409` | Time slot conflicts with an existing reservation |

---

### DELETE /api/calendar/reservations/:id

Cancel a reservation. The requester may cancel their own; managers and admins
may cancel any reservation.

__Auth__: authenticated

__Response__ `204 No Content`

__Errors__: `401`, `403` (not allowed to reserve at all), `404`. A caller who is neither the requester nor a manager gets `404` for a reservation that exists and for one that does not, with the same body.

---

## For other add-ons (in-process)

Another add-on books through `CalendarDataManager`, not over HTTP ([#2965](https://github.com/jwilleke/ngdpbase/issues/2965)):

```ts
const calendar = engine.getManager('CalendarDataManager') as CalendarDataManager;
```

`POST /api/calendar/reservations` is unchanged: it stores `CONFIRMED` only, and a requester cannot ask for `TENTATIVE` over HTTP. The three methods below are not routes, so they check no permission: the calling add-on decides who may call them.

### `reserve(input)`

Runs `checkConflict`, then `create`. `status` is `TENTATIVE` unless `input.status` is `'CONFIRMED'`. The event is always `CLASS: CONFIDENTIAL` and `TRANSP: OPAQUE`, as an HTTP reservation is. A `TENTATIVE` booking holds its slot: `checkConflict` does not look at status. Put the requester block in `_private` (`requester` as an identity `@id`, `requesterEmail`, `notes`) and set `createdBy`.

Throws `CalendarConflictError` (exported from the manager) when the slot is taken, and a plain `Error` for a missing title, a start or end that is not ISO 8601, or an end that is not after the start. Each message says what to do next.

### `setChecklist(id, { ticked, by, at })`

Stores the result in `_private.checklist`, replacing an earlier one. The rest of `_private` is kept, so `requester`, `requesterEmail` and `notes` survive. `ticked` is an array of ticked values, the same shape the Forms `checklist` field type uses; `by` is the identity `@id` of who recorded it; `at` is an ISO 8601 datetime. `stripPrivate` hides it from every viewer but the requester and a manager. Throws `Event not found` for an id that is not there.

### `confirm(id)`

Moves a `TENTATIVE` booking to `CONFIRMED` and returns it. A `CONFIRMED` booking is returned as it is. Throws `Event not found` for an id that is not there, and refuses a `CANCELLED` one.

---

## ICS Feed

### GET /api/calendar/:calendarId/feed.ics

RFC 5545 iCalendar subscription feed for a single calendar. `CONFIDENTIAL` events
are excluded. An event whose start or end cannot be written as a date (not a date, or a year outside 0 to 9999, an end an hour after the start included) is left out, with a line in the server log naming the calendar and the event id but none of its text, and the rest of the feed is still served. An organizer's display name is written as a quoted string, its double quotes dropped, so a name cannot add a parameter. Control characters in an event's text, such as a stored line break in a title or organizer, are dropped, so no event's text can add a line to the feed; a line break in a description is written as an escaped `\n`. A `url` stored before the address rule is left out of its event, and so is one with a line or paragraph separator (U+2028, U+2029) or the next-line character (U+0085), which a `url` is now refused with. Subscribe from Apple Calendar, Google Calendar, or any CalDAV client.

__Auth__: none for `public` calendars. An `authenticated` calendar's feed needs `calendar-read` (a signed-in account) and a `private` calendar's `calendar-manage`; for anyone else the feed answers `404`. A calendar app that cannot sign in to the site therefore cannot subscribe to a calendar that is not public.

__Response__ `200 OK` with `Content-Type: text/calendar`

```
BEGIN:VCALENDAR
PRODID:-//ngdpbase//Calendar//EN
VERSION:2.0
BEGIN:VEVENT
UID:550e8400-e29b-41d4-a716-446655440000@ngdpbase
SUMMARY:Annual BBQ
DTSTART:20260704T120000
DTEND:20260704T150000
STATUS:CONFIRMED
CLASS:PUBLIC
END:VEVENT
END:VCALENDAR
```

---

## Admin dashboard

### GET /admin/calendar

Management dashboard rendered as HTML. Shows all enabled calendars; reservation
calendars include `_private` columns. Provides create/edit/delete UI for events.

__Auth__: `admin` or `clubhouse-manager`

__Response__ `200 OK` HTML page, or `401` redirect to login.

---

## Common error shape

All error responses use:

```json
{ "error": "Human-readable message" }
```
