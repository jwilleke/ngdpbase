---
name: RequestManager
description: One core way to review requests — an add-on files one naming the permission whose holders decide; they are notified, approve or reject on /reviews, and the add-on's handler carries an approval out (#2072)
dateModified: '2026-12-31'
category: managers
code: src/managers/RequestManager.ts
---

# RequestManager

RequestManager owns one fact: __the requests for review__ ([#2072](https://github.com/jwilleke/ngdpbase/issues/2072)). Generic work comes to core first, so no add-on builds its own queue: the forms add-on's "needs review", association's occupancy submissions and accommodation's owner changes all file here.

__Renamed from ReviewManager__ ([#2798](https://github.com/jwilleke/ngdpbase/issues/2798), slice 1 of [#2227](https://github.com/jwilleke/ngdpbase/issues/2227)). For one release `getManager('ReviewManager')` returns this manager and logs a deprecation warning once; nothing else was renamed (the `review_requests` table, `/reviews`, the `association-review` permission, `host.registerReviewHandler` and the audit event names), so there is no data migration.

It asks for everything else:

- __Who decides__ is the PDP's. A request names a permission (`decidePermission`), never a role; every list and decision asks the PDP with the caller's context.
- __Who is told__ is `PolicyDecisionPoint.usersHolding(decidePermission)`. Nobody holding it is logged only, since an empty target list means every user.
- __The work__ is the filing add-on's handler, registered under its own prefix.

## Why this manager

[Manager-SOT](Manager-SOT.md): one fact, one owner. No existing manager owns requests: NotificationManager tells users things and keeps nothing to decide; BackgroundJobManager runs work, it does not hold a question for a user; the forms add-on's submission status is one add-on's own data. A request is a new kind of record, with its own door, so it gets its own manager.

## The door

| Call | Who may | What it does |
| --- | --- | --- |
| `fileRequest(ctx, { kind, subject, summary, details, decidePermission, handlerId })` | add-on code, for a handler it registered; `ctx` is whoever it is for (a public form's visitor included) | Validates, stores the request open, records `review-filed`, notifies the holders |
| `listOpen(ctx)` | anyone; returns only what `ctx` may decide | Open requests, oldest first, at most `ngdpbase.reviews.list-limit` |
| `get(ctx, id)` | a holder of the request's permission | One request, open or decided; `ReviewRefusedError` otherwise |
| `decide(ctx, id, 'approve' \| 'reject', note?)` | a holder of the request's permission (`pdp.decide`, so step-up applies) | Reject closes it; approve runs the handler with `ctx`, then marks it approved |
| `listQueue(ctx)` | anyone; returns only requests routed to `ctx` that `ctx` may decide | Open requests whose current handler is `ctx` ([Routing](#routing-assignment-and-forwarding)), oldest first |
| `assign(ctx, id, to?)` | a holder of the request's permission (`pdp.decide`) | Moves it to `assigned`, routed to `to` or its current handler; one `AssignAction` row; records `review-assigned` |
| `forward(ctx, id, to, note?)` | a holder of the request's permission (`pdp.decide`) | Hands it to another handler, status unchanged; one `TransferAction` row; records `review-forwarded` |
| `resendEmail(ctx, id)` | a holder of the request's permission (`pdp.decide`) | Sends the generic email notice again to the open request's current email group; one `SendAction` row; records `review-email-resent` |
| `registerRouteHandler(owner, handlerId, fn)` | core, for an add-on, through `host.registerRouteHandler` | Code that takes requests routed to it; `handlerId` must be `<owner>.<name>` |
| `registerHandler(owner, handlerId, fn, onStatusChange?)` | core, for an add-on, through `host.registerReviewHandler` | `handlerId` must be `<owner>.<name>`; optional `onStatusChange` hears every status change |

- `kind` and `handlerId` start with the filing add-on's slug (`accommodation.new-owner`); `host.reviews.fileRequest` holds an add-on to its own slug, and the manager holds a request's `kind` to its handler's add-on.
- `decidePermission` must be declared in `ngdpbase.permissions.definitions` and grantable; anything else is refused at filing (`ReviewInputError`), since nobody could decide it.
- `subject` (200 characters) and `summary` (500) are one line each; `details` is label and value pairs, at most `ngdpbase.reviews.details-max-bytes` as JSON.
- Filing asks no permission: only add-on code reaches it, and only for its own registered handler. A route that lets users file (a form) asks its own permission first (`form-submit`).

## Routing, assignment and forwarding

[#3029](https://github.com/jwilleke/ngdpbase/issues/3029), slice 3 of [#2227](https://github.com/jwilleke/ngdpbase/issues/2227). A request type's handler is set in its add-on's configuration, `ngdpbase.addons.<slug>.routing`, keyed by the part of `kind` after the slug, with an optional `default`:

```json
"ngdpbase.addons.request-response.routing": {
  "repair":      { "handler": { "permission": "maintenance-handle" } },
  "pest-control": { "handler": { "code": "request-response.pest" } },
  "default":     { "handler": { "email-group": "board@example.org" } }
}
```

- A handler is one of three kinds: a __permission__ (a group; its holders are found with `PolicyDecisionPoint.usersHolding()` and get the generic in-app notice), an __email group__ named in that routing configuration (one generic email to the address; the only way to route to one person), or __code__ an add-on registered with `host.registerRouteHandler('<slug>.<name>', fn)` (called with the request and the router's context).
- No entry, no `default`, or an entry naming something the site cannot route to (an ungrantable permission, unregistered code): the request goes to the holders of its `decidePermission`, as before, and a bad entry is logged.
- `assign` and `forward` take a handler as `{ permission }`, `{ 'email-group' }` or `{ code }`. An email group must be one set in the add-on's routing configuration, so an address cannot be typed in. Forwarding to the current handler is refused.
- Who may assign or forward is always asked of the PDP by the request's `decidePermission`; no usernames or roles are named. Being the handler does not give the right to decide.
- Each assignment and forward writes one history row (`AssignAction`, `TransferAction`) with `fromHandler`, `toHandler`, the actor and the time. `CreateAction` rows carry the first handler as `toHandler`.
- `listQueue(ctx)` follows the current handler: a permission `ctx` holds, or an email group equal to `ctx`'s account email; code is in no person's queue. A forwarded request leaves the previous handler's queue. `listOpen` (the `/reviews` list) is unchanged.
- Notices and emails name only the request's kind. The route is kept in `review_requests.routed_to` and the history's `from_handler` and `to_handler` (migration `20261230120000`); rows filed before it stay with their decide permission.

## Requester and queue views

[#3030](https://github.com/jwilleke/ngdpbase/issues/3030), slice 4 of [#2227](https://github.com/jwilleke/ngdpbase/issues/2227). `listPersonal(ctx, 'requests' | 'queue', filter)` answers the [MyRequests](../plugins/MyRequestsPlugin.md) and [MyQueue](../plugins/MyQueuePlugin.md) plugins, scoped to `ctx`, which needs `profile-manage`. The requester view holds only requests `ctx` filed. The queue holds requests routed to `ctx`, as `listQueue` does, and those escalated to it: `escalate(ctx, id, note, target)` may name a permission or an email group, kept as `toHandler` on the escalation's history row; see [Automatic SLA escalation](#automatic-sla-escalation).

Due times come from the filing add-on's `ngdpbase.addons.<slug>.sla`, keyed like its routing, with `respond-within` (until a handler first acts), `resolve-within` and optional `pause-while`, as ISO 8601 durations. Durations count weekday hours in `ngdpbase.time-zone`; `stat` counts calendar hours. The clock stops while the request is `waiting-on-requester`. With no entry a request has no due time.

## Automatic SLA escalation

[#3032](https://github.com/jwilleke/ngdpbase/issues/3032), slice 6 of [#2227](https://github.com/jwilleke/ngdpbase/issues/2227). The BackgroundJobManager job `core.request-sla-escalation` runs every five minutes and escalates unfinished requests by the same `ngdpbase.addons.<slug>.sla` rules:

```json
"ngdpbase.addons.request-response.sla": {
  "repair": {
    "respond-within": "P2D",
    "resolve-within": "P14D",
    "pause-while": ["waiting-on-requester"],
    "escalate": [
      { "after": "P2D", "to": { "permission": "maintenance-lead" } },
      { "after": "P7D", "to": { "permission": "executive-read" }, "cc": ["board@example.org"] }
    ]
  },
  "default": { "respond-within": "P3D", "resolve-within": "P30D" }
}
```

- Each `after` counts from filing on the request's clock and pauses while the request is `waiting-on-requester` (and in any other status its `pause-while` names). Steps run in order.
- Priority is HL7 FHIR `RequestPriority`: `routine` (default), `urgent`, `asap` and `stat`. Only `stat` counts calendar hours; the others count Monday-to-Friday hours in the site's time zone.
- The add-on that files a request may pass `sla` with any of these fields. Each field replaces that field of the configured rule, for both displayed deadlines and escalation (migration `20261231160000`). An empty `escalate` list turns escalation off for that request.
- Each step fires once, across restarts: it sets the escalated flag and writes an `InformAction` history row, leaving the status and current handler as they were. Approved requests are still watched; resolved, closed, rejected and withdrawn requests are not.
- The target and optional `cc` addresses get a generic alert naming the request's kind. The requester gets only a generic note that more people are looking at the request. Email addresses must be ones the site set in the add-on's routing or SLA configuration. Escalation does not change who may read or decide a request. Alerts are sent once, without automatic retry.

`GET /requests/:id` shows one request to its requester or a holder of its decide permission; anyone else gets 404. The requester sees what they filed, the status history and shared replies. Handlers' own notes, failures and routing remain visible only to holders of the decide permission. `POST /requests/:id/reply` adds a shared reply (`review-replied`); a requester's reply moves a request waiting on them back to `in-progress`. `POST /requests/:id/withdraw` withdraws the requester's request (`review-withdrawn`). Handlers decide from the same page through the existing decision route. Migration `20261231000000` marks shared replies. Every write bumps the `RequestManager` cache topic.

## Outsider private links

[#3451](https://github.com/jwilleke/ngdpbase/issues/3451). An add-on that files a request for someone without an account passes `outsiderEmail` to `fileRequest`. RequestManager emails that address a private link, built on `ngdpbase.application.base-url`, with 256 random bits; the database keeps only its SHA-256 hash (migration `20261231010000`). The forms add-on does this for an anonymous submission to a form that needs review, when the submitter gave a valid email address and the form sends notifications.

`GET /request-link/:token` shows the requester's view of that one request, without internal notes. `POST /request-link/:token/reply` and `POST /request-link/:token/withdraw` act on it. The link has no time limit: it keeps working while the request is approved or resolved and stops working when the request is closed, rejected or withdrawn. Attempts are limited per client address.

A handler resends the link with `POST /requests/:id/resend-link`. The outsider can ask for a new one at `/request-link-resend` with the request ID and the same email address. A resent link goes only to the original address and replaces the earlier one; if the email fails, the earlier link keeps working.

## Status-change callbacks

[#3031](https://github.com/jwilleke/ngdpbase/issues/3031), slice 5 of [#2227](https://github.com/jwilleke/ngdpbase/issues/2227). An add-on may pass a third argument to `host.registerReviewHandler(handlerId, fn, onStatusChange)`. After each status change is saved, RequestManager calls that callback with `{ requestId, handlerId, changeId, fromStatus, toStatus }` only: no subject, summary, details, note or user. This includes rejection and withdrawal. Filing, notes, escalation, forwarding without a status change, and refused changes call nothing. Only the handler named when the request was filed hears it, in order per request, after the request's lock is released.

If the callback throws or rejects, the status change stands. RequestManager writes a failed `InformAction` row to the request's history and queues the BackgroundJobManager job `core.request-status-callback-retry`. That job retries at once and, if needed, every minute, up to three retries; each retry writes a history row. A retry sends the same `changeId`, so the add-on can ignore a repeat; it may arrive after a later change to the same request. Pending retries are held in memory and are lost if the server restarts; the failure stays in the request's history.

## Email results and Resend

[#3033](https://github.com/jwilleke/ngdpbase/issues/3033), slice 7 of [#2227](https://github.com/jwilleke/ngdpbase/issues/2227). When a request is filed, assigned or forwarded to an email group, EmailManager sends one email in the background, as before: no outbox and no automatic retry. The result is a schema.org `SendAction` row in the request's history, `CompletedActionStatus` when sent and `FailedActionStatus` when it failed or EmailManager is missing. The note is fixed text; the mail server's own error, which can name an address, is not copied into it. The email row does not change the request's status and calls no status-change callback.

`resendEmail(ctx, id)`, and the __Resend email__ button on `/reviews` and the Executive Hub (`POST /reviews/:id/resend`), send the same generic notice again to the current email group of an open request, after a failure or whenever the notice is needed again (including requests filed before this version). The address must still be one of the add-on's configured email groups. Each resend writes its own row. Emails for one request are sent one after another, so their rows stay in order, without holding up other actions on the request. Every email names only the request's kind.

This works with the database the site chooses; it adds no encryption requirement. RequestManager's existing requirement is tracked in [#3409](https://github.com/jwilleke/ngdpbase/issues/3409).

## Complete or not

On approval the handler runs __in the decider's request, awaited__, not as a background job: the reviewer is told at once whether it was done. A handler does I/O (create an account, send an invitation), not CPU-heavy work.

- The handler returns `{ summary }`: the request is approved, with that summary as its outcome, shown to the reviewer.
- The handler throws (or the add-on is not running): the request __stays open__, with the error's message and the time recorded as its failure and shown on `/reviews`; `ReviewHandlerFailedError` reaches the route. Approving again retries.
- One decision at a time per request (`KeyedSerial`), so two reviewers approving at once run the handler once; the second is told it was approved already (`ReviewNotOpenError`).

## Storage

Requests live in core's application database, table `review_requests` (migration `20261025120000`), through `DatabaseManager.getHandle()`. A request's summary and details can be personal (a new owner's name and email), so, as the [storage guide](../guides/storage-developer-guide.md#declaring-a-database) asks of anything personal, they are kept __only while that database is encrypted__ (SQLCipher, `NGDPBASE_DATABASE_KEY`):

- `ngdpbase.database.provider` `none`: the manager is off (`markDisabled`), and every call throws `ReviewsUnavailableError` naming the fix.
- A `sqlite` database without a key: the manager needs attention (`markNeedsAttention`, the admin dashboard), and it stores no request.

What leaves the database is names only. The notice to deciders is generic: "A `<kind>` request is waiting for your review on the Reviews page (/reviews)", with no subject, summary or name, because notifications are stored in the clear. The audit records and log lines carry the request's id, kind and handler, never its words or a handler's failure text. After a decision, `/reviews` is redirected to with only an outcome code and the id (`?done=approved&id=<uuid>`); the page builds the message from the store, under the viewer's own decide check, so no request text is in a URL, a log or the browser history.

__This covers RequestManager's store only.__ What the filing add-on keeps for itself is its own, and the forms add-on keeps each "needs review" submission as plain JSON in its data folder until the request is decided ([storage guide, Known gaps](../guides/storage-developer-guide.md#known-gaps)).

It is backed up and restored with the application database by DatabaseManager; RequestManager writes no backup code and declares no folder.

## Configuration

- `ngdpbase.reviews.retention-days` (365): a decided request older than this is removed, at start and whenever a request is filed (one indexed delete). `0` keeps them. Open requests are never removed.
- `ngdpbase.reviews.list-limit` (200): the most open requests `listOpen` returns.
- `ngdpbase.reviews.details-max-bytes` (65536): the largest `details` accepted, as JSON.

## Audit

Seven events, each `grantable: false` and on-failure `continue`, recorded by this manager with `actorOf(ctx)`: `review-filed`, `review-approved`, `review-rejected`, `review-failed` (approved, not carried out; `result: failure`), `review-assigned` `review-forwarded` (with the kind of handler it went to, never an email address) and `review-email-resent`. Each carries the request's id as `resource` and its kind, handler and permission; never its subject, summary, details, note or the handler's failure text, which may name someone. The add-on's own actions (the account it creates, the invitation) are recorded by their own doors.

## The reviewer screen

`GET /reviews` lists `listOpen` for the signed-in user (`profile-manage`, which every user holds), with Approve, Reject and an optional note; `POST /reviews/:id/decide` decides. Times are shown in the viewer's local time. A refusal goes through the route's refusal (step-up asks for a fresh sign-in). Users read about it on the shipped [Reviews](/view/reviews) page.

The Executive Hub (`GET /executive`, for holders of `executive-read`, [#2093](https://github.com/jwilleke/ngdpbase/issues/2093)) shows the same `listOpen` answer as its list of requests waiting for the board, and decides through the same `POST /reviews/:id/decide`; the form adds `return=executive`, the one value that sends the viewer back to the hub instead of `/reviews`. A request is "for the board" when its decide permission is one the site grants to the `executive` role; core names no such permission itself. Users read about it on the shipped [Executive Hub](/view/executive-hub) page.

## Known gaps

- An add-on that registers no status-change callback is not told of a rejection (the forms add-on's submission stays `pending`). The one-at-a-time rule holds within one server process; two processes on one database could both run a handler. Nothing links to `/reviews` but the notification and the help page. A "needs review" form submission is kept as plain JSON by the forms add-on, outside the encrypted store (storage guide). Handlers are forgotten when an add-on fails to load or the site shuts down; turning an add-on off takes effect at the next start, so there is no runtime unload to hook. A request whose permission asks for a fresh sign-in (`step-up`) is left off a reviewer's list until they sign in again, since the list asks `permits`, not `holds`. Association's occupancy forms decide through it ([#2112](https://github.com/jwilleke/ngdpbase/issues/2112), approval applied as the system); a form rejected on `/reviews` shows as rejected on association's own page only when that page next lists. Core's decide carries no decider inputs, so an approval cannot take a value the reviewer types (association uses a 100% share and a username made from the form).
