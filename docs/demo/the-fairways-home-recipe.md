# The Fairways Home page recipe

How an administrator builds The Fairways Home page from three pages. It is slice 12 of [#2391](https://github.com/jwilleke/ngdpbase/issues/2391), tracked in [#2570](https://github.com/jwilleke/ngdpbase/issues/2570), and follows the [Home build design](../design/fairways-home-design.md#how-home-is-put-together). The copy and photos below are samples. Replace them with the real ones before the page goes live.

## What each viewer sees

| Viewer                                            | Home shows                                                                     |
| ------------------------------------------------- | ------------------------------------------------------------------------------ |
| Signed out                                        | The visitors section: headline, three photos, community life, why live here     |
| Owner or occupant                                 | This week's events, notices, "Join the discussion", then their own unit         |
| Admin with no unit                                | The same as an owner, without the unit panel                                    |
| Signed in, not an owner, an occupant or an Admin  | The header and menu only (Jim, [#2391](https://github.com/jwilleke/ngdpbase/issues/2391#issuecomment-7459544728), 2026-12-06) |

Each piece decides on its own who sees it:

- `show='signedout'` on the visitors Insert shows it to a signed-out viewer only. Every signed-in viewer, an Admin included, gets nothing ([InsertPlugin](../plugins/InsertPlugin.md)).
- The residents page's `audience: [owner, occupant]` lets in owners, occupants and holders of `admin-system`. `denied='none'` on its Insert shows everyone else nothing, not even a note.
- `CalendarAgenda`, `AssociationNotices` and `MyUnit` each show nothing to a signed-out viewer as well. `MyUnit` shows nothing to an account with no current ownership or occupancy entry, which is what leaves the unit panel off an Admin's Home.

## What the site needs first

- The calendar add-on, with the `association-events` and `clubhouse` calendars ([CalendarAgendaPlugin](../plugins/CalendarAgendaPlugin.md)).
- The association add-on from ngdpbase-addons, for `[{AssociationNotices}]` ([ngdpbase-addons#64](https://github.com/jwilleke/ngdpbase-addons/issues/64)).
- The accommodation add-on from ngdpbase-addons, for `[{MyUnit}]` and the daily job that keeps the `owner` and `occupant` roles current ([ngdpbase-addons#67](https://github.com/jwilleke/ngdpbase-addons/issues/67)). `[{MyUnit}]` draws its own `fw-home-unit` panel from [ngdpbase-addons#81](https://github.com/jwilleke/ngdpbase-addons/pull/81) on, which is why the recipe calls it with no wrapper.
- The `fairways` theme, whose `home.css` styles the `fw-home-*` classes used below ([#2569](https://github.com/jwilleke/ngdpbase/issues/2569)).

## Build it

1. Create the page `Home Visitors` with the body below. Leave its audience empty, so a signed-out viewer may read it.
2. Create the page `Home Residents` with the body below. In the editor, set its audience to `owner` and `occupant`.
3. Attach the photos to `Home Visitors` (see [Photos](#photos)).
4. Replace the body of `Home` with the body below.
5. Check each row of [What each viewer sees](#what-each-viewer-sees): signed out, as an owner, as an Admin with no unit, and as an account with neither role.

### Home

<!-- recipe: Home -->

```text
[{Insert page='Home Visitors' show='signedout' caption='none'}]

[{Insert page='Home Residents' denied='none' caption='none'}]
```

### Home Visitors

Sample copy. Nothing on this page names a person or a unit, and it has nothing to sign up for.

<!-- recipe: Home Visitors -->

```text
<div class="fw-home-panel">
<h2 class="fw-home-title">A quiet place to call home in Mount Vernon</h2>

<div class="fw-home-photos">
<div>[{Image src='fairways-home-1.png' alt='Sample photo: the clubhouse' class='fw-home-photo'}]</div>
<div>[{Image src='fairways-home-2.png' alt='Sample photo: homes along the fairway' class='fw-home-photo'}]</div>
<div>[{Image src='fairways-home-3.png' alt='Sample photo: neighbours at a summer cookout' class='fw-home-photo'}]</div>
</div>

</div>

<div class="fw-home-panel">
<h2 class="fw-home-title">Community life</h2>

Neighbours meet for coffee at the clubhouse every week, and the association runs a cookout each summer and a holiday party each winter. Volunteers look after the gardens and welcome new residents.

</div>

<div class="fw-home-panel">
<h2 class="fw-home-title">Why live here</h2>

The grounds are kept for you, the clubhouse is yours to use, and downtown Mount Vernon is a short drive away. Ask a resident what they like about it.

</div>
```

### Home Residents

Set the audience to `owner` and `occupant`. The order is item 2 of the [approved list](https://github.com/jwilleke/ngdpbase/issues/2391#issuecomment-7245259520): this week, notices, the discussion, then the unit panel. Replace the sample Google Group address with the residents' group.

<!-- recipe: Home Residents -->

```text
<div class="fw-home-panel">
<h2 class="fw-home-title">On this week</h2>

[{CalendarAgenda calendarId='association-events,clubhouse' days='7' max='5'}]

</div>

<div class="fw-home-panel">
<h2 class="fw-home-title">Notices</h2>

[{AssociationNotices max='3'}]

</div>

<div class="fw-home-discussion">
<h2 class="fw-home-title">Join the discussion</h2>

Residents talk things over in the residents' Google Group. Ask to join with the email address you use on this site.

<a class="fw-home-button fw-home-button-primary" href="https://groups.google.com/g/sample-residents-group">Join the discussion</a>

</div>

[{MyUnit}]
```

## Photos

Photos are attachments on `Home Visitors`, so an administrator changes them by editing that page: upload the new file under the same name, or upload a new file and change its `src`. The three sample files, plain coloured placeholders, are in [the-fairways-home/](the-fairways-home/); replace them with real photos and real alt text before the page goes live. Keep each `[{Image}]` in its own `<div>` inside `fw-home-photos`, with `class='fw-home-photo'`: that is what puts them three to a row, and one to a row on a phone.

## Not done here

The live Home page on The Fairways is not changed by this recipe. That is a hand step, left until Jim or a volunteer supplies the real copy, photos and Google Group address ([#2570](https://github.com/jwilleke/ngdpbase/issues/2570)).
