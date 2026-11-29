# The Fairways Home page: build design for the 23 approved items

Design for [#2566](https://github.com/jwilleke/ngdpbase/issues/2566), a step of the epic [#2391](https://github.com/jwilleke/ngdpbase/issues/2391). It turns the [23-item requirements list](https://github.com/jwilleke/ngdpbase/issues/2391#issuecomment-7245259520), which Jim approved on 2026-11-29, into build slices, and maps every item to a slice or to something already built. Nothing here is built.

## In plain words

The Fairways Home page shows one thing to people who are not signed in and another to residents.

- __Signed out__, Home is for people thinking of buying: photos, community life and why it is a good place to live. Nothing on it names a person or a unit, and it has nothing to sign up for.
- __Signed in as an owner or an occupant__, Home shows what is on this week, the board's notices, a "Join the discussion" button, and the person's own unit.
- __Signed in as an Admin with no unit__, Home is the same as for an owner, without the unit panel. This is decided by role, never by username (Jim, 2026-11-29).
- __Owners only__ also get an owners' page with notices from the executive, which can also be emailed to every current owner.

Most of what this needs is new code in the association and accommodation add-ons, plus two pieces of core (an "add an event" form and an "on this week" list) and one change to how Home shows its visitors section. The [wireframes](https://github.com/jwilleke/ngdpbase/issues/2566#issuecomment-7255182348) show the three Home states, each box labelled with its item number.

What Jim is asked to decide is on [#2391](https://github.com/jwilleke/ngdpbase/issues/2391#issuecomment-7255185873) and listed under [Questions for Jim](#questions-for-jim).

## Prior work

Searched on 2026-11-29 at master `27b35ac9d` and ngdpbase-addons `0a473d1`: `docs/` (design, planning, plugins, guides), open and closed issues and pull requests on `jwilleke/ngdpbase` and `jwilleke/ngdpbase-addons` for notices, agendas, audience by role, owners, occupants, iCal and "Start here", and `git grep` in `src/`, `addons/` and the add-ons for the same terms.

| Where                                                                                                                                                                                                                                                                  | What it gives us                                                                                                                                     | Covers                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| [Build plan, 2026-11-22](https://github.com/jwilleke/ngdpbase/issues/2391#issuecomment-7079932537)                                                                                                                                                                     | Slices 1 to 17 for the requirements as they stood then                                                                                               | Slices 5 to 17 below keep its numbers           |
| [#2479](https://github.com/jwilleke/ngdpbase/pull/2479) (slice 1)                                                                                                                                                                                                      | Each calendar's `visibility` is enforced; none falls back to public                                                                                  | Item 8, read side                              |
| [#2546](https://github.com/jwilleke/ngdpbase/issues/2546), merged as [#2547](https://github.com/jwilleke/ngdpbase/pull/2547) (slice 2)                                                                                                                                 | A calendar names its own manage permission                                                                                                           | Item 8, write side; used by slices 5, 9, 10    |
| [#2548](https://github.com/jwilleke/ngdpbase/issues/2548), merged as [#2549](https://github.com/jwilleke/ngdpbase/pull/2549) (slice 3)                                                                                                                                 | A form can require its own permission to submit (`submitPermission`)                                                                                 | Used by slices 6 and 9                         |
| [#2550](https://github.com/jwilleke/ngdpbase/issues/2550), merged as [#2551](https://github.com/jwilleke/ngdpbase/pull/2551) (slice 4)                                                                                                                                 | Insert reads through the page door, so it honours `audience`; `denied='none'` shows nothing                                                          | The residents section of Home                  |
| [ngdpbase-addons#60](https://github.com/jwilleke/ngdpbase-addons/issues/60) (open)                                                                                                                                                                                     | `accommodation-self` moves from Vault Owner to the Owner and Occupant roles; occupant edits become owner-only                                        | Items 14, 16, 17, 18, 20                       |
| accommodation add-on: `ResidencyManager.reconcileRoles` and the daily job `accommodation.roles`                                                                                                                                                                        | The `owner` and `occupant` roles follow the current ownership and occupancy entries, once a day                                                     | Item 5 ("current only"), item 19               |
| accommodation add-on: __Admin → Owners and occupants__ (`/addons/accommodation/residents`), and the Owner and Occupant role member lists                                                                                                                                | Every unit with its current owners and occupants                                                                                                     | Item 22                                        |
| [#2565](https://github.com/jwilleke/ngdpbase/issues/2565) (closed)                                                                                                                                                                                                     | The consolidated requirements                                                                                                                        | The input to this design                       |
| [ngdpbase-addons#59](https://github.com/jwilleke/ngdpbase-addons/issues/59) (open)                                                                                                                                                                                     | An occupants' discussion list run with the site                                                                                                      | Not used: item 3 keeps the Google Group link   |

Not found anywhere: a notice store, a notices list, an agenda list for Home, an iCal reader for feeds, a "My unit" plugin, an owners-only page, a bulk email to owners, or an approval step for an owner's billing change. __No existing design or build covers these, so the design goes ahead.__

## Data flow

The diagram shows what each viewer can reach, where credentials live, and the three places a person approves: an executive posting a notice (and choosing to email it), an executive approving an owner's billing change, and Jim's hand edit of the live Home page.

```mermaid
flowchart LR
  subgraph Browser["Browser (untrusted)"]
    V["Signed-out visitor"]
    R["Signed-in owner or occupant<br/>session cookie only"]
    A["Signed-in Admin, no unit"]
    E["Executive<br/>holds association-notice-post"]
  end

  subgraph Core["ngdpbase core (server)"]
    PD["Page door<br/>audience by role;<br/>admin-system passes any audience"]
    INS["Insert<br/>residents section: audience owner, occupant<br/>visitors section: signed-out only (slice 18)"]
    CAL["Calendar add-on<br/>visibility + per-calendar manage permission"]
    FEED["Feeds add-on<br/>City iCal, bureau page"]
    MAIL["EmailManager<br/>SMTP credentials in site config"]
    AUD["Audit log"]
  end

  subgraph Addons["ngdpbase-addons (server)"]
    NOTE["association: notice store<br/>for residents or owners"]
    OWN["accommodation: ownership and occupancy entries<br/>daily role sync to owner and occupant"]
    UNIT["My unit panel<br/>own units only"]
    BILL["Billing change request"]
  end

  subgraph Outside["Outside the site"]
    GG["Residents' Google Group<br/>link only, nothing read"]
    MV["mtvernonoh.gov and visitknoxohio.org"]
    INBOX["Owners' and group inboxes"]
  end

  V --> PD
  R --> PD
  A --> PD
  PD --> INS
  INS --> CAL
  INS --> NOTE
  INS --> UNIT
  INS --> FEED
  UNIT --> OWN
  OWN -->|"roles owner, occupant"| PD
  FEED -->|"guarded fetch"| MV
  R -->|"Join the discussion"| GG
  E -->|"person approves: post, tick email"| NOTE
  NOTE -->|"hidden copy, current owners from entries"| MAIL
  MAIL --> INBOX
  NOTE --> AUD
  R -->|"owner asks"| BILL
  E -->|"person approves billing change"| BILL
  BILL --> OWN
  J["Jim: hand edit of the live Home page"] -->|"person approves"| PD
```

No credential reaches the browser beyond its own session cookie. SMTP credentials stay in the site's configuration; the Google Group is only linked, never read or written.

## What exists today

- __Page audience works by role.__ A page's `audience` is matched against the viewer's roles and username ([`frontmatterAccess.ts`](https://github.com/jwilleke/ngdpbase/blob/27b35ac9d/src/utils/frontmatterAccess.ts#L142)). A viewer holding `admin-system` passes any audience. So `audience: [owner, occupant]` already limits a page to owners and occupants, and an Admin with no unit already passes it, without naming any account (item 5, item 19).
- __Owner and occupant are roles, kept current.__ The accommodation add-on's daily job `accommodation.roles` gives `owner` and `occupant` to people with a current entry and takes them away when it ends ([`ResidencyManager.ts`](https://github.com/jwilleke/ngdpbase-addons/blob/0a473d1/addons/accommodation/managers/ResidencyManager.ts#L435)). An entry that ends today stops showing the residents section after the next run, at 00:05.
- __Insert honours audience__ through the page door and can show nothing when refused (`denied='none'`, [#2550](https://github.com/jwilleke/ngdpbase/issues/2550)). It cannot show a section only to signed-out visitors: an audience of `anonymous` would still admit an Admin.
- __On The Fairways site (read 2026-11-29):__ `admin` and `clara` hold the Admin role ([result](https://github.com/jwilleke/ngdpbase/issues/2566#issuecomment-7255183530)). The Executive role has no members. The `Members Only` page's audience lists `reader`, which 154 of 155 accounts hold. The `Change Occupancy` page still links only the old website.

## How Home is put together

Home stays one wiki page, edited by hand on the live site (slice 12), with two inserted sections:

1. __Visitors section__, shown only to a signed-out viewer (slice 18): headline, three photos, community life, why it is a good place to live.
2. __Residents section__, a page with `audience: [owner, occupant]`, inserted with `denied='none'`: "On this week" (slice 10, with Mount Vernon from slices 14 to 16), notices (slice 8), the "Join the discussion" button and how-to-join line, then "My unit" (slice 19). Admins pass the audience; "My unit" shows nothing to an account with no current entry.

## Mapping of the 23 items

| Item | Requirement                                                   | Built by                                                                                                                                                                                                                                                                                                                       |
| ---- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | Home serves buyers signed out and residents signed in        | Slice 12 (the page), slice 18 (visitors section); [#2550](https://github.com/jwilleke/ngdpbase/issues/2550) merged (residents section)                                                                                                                                                                                        |
| 2    | Signed-in order: this week, notices, discussion               | Slice 12, with slices 8 and 10                                                                                                                                                                                                                                                                                                 |
| 3    | "Join the discussion" button to the Google Group              | Slice 12 (a link and one line; nothing read from the group)                                                                                                                                                                                                                                                                    |
| 4    | Nothing to sign up for signed out                             | Slice 12, slice 18                                                                                                                                                                                                                                                                                                             |
| 5    | Every current owner and occupant sees the signed-in Home; Admin with no unit sees it without the unit panel | Already works by role: page audience and the daily role sync. Slice 12 (the residents section), slice 19 (unit panel), slice 18 (Admin does not see the visitors section)                                                                                                                       |
| 6    | Board notices, "Send to Occupants"                            | Slices 5, 6, 7, 8; slice 23 (group address)                                                                                                                                                                                                                                                                                    |
| 7    | Events Calendar and "Add an event"                           | Slices 5, 9, 10                                                                                                                                                                                                                                                                                                                |
| 8    | Each calendar has its own permissions and a visibility        | Merged: [#2479](https://github.com/jwilleke/ngdpbase/pull/2479), [#2547](https://github.com/jwilleke/ngdpbase/pull/2547). Slice 23 (clubhouse `authenticated`). Question 3                                                                                                                                                     |
| 9    | Mount Vernon events, feed-down line                           | Slices 14, 15, 16 (14 and 16 blocked on network access)                                                                                                                                                                                                                                                                        |
| 10   | Header and menu unchanged, no buyer story signed in, sample copy | Slices 11 and 12; slice 18                                                                                                                                                                                                                                                                                                   |
| 11   | "New here? Start here" page and reminder                      | Slice 17 (blocked on the 5 items being chosen)                                                                                                                                                                                                                                                                                 |
| 12   | Welcome note on approval                                      | Slice 13                                                                                                                                                                                                                                                                                                                       |
| 13   | `Change Occupancy` links `Occupancy Information`              | Jim's own page edit, not a slice. Still open: on 2026-11-29 the page links only the old website                                                                                                                                                                                                                                |
| 14   | Owners edit occupants; occupants cannot                       | [ngdpbase-addons#60](https://github.com/jwilleke/ngdpbase-addons/issues/60) (owner-only permission); the page `/addons/accommodation/mine` already exists                                                                                                                                                                       |
| 15   | Owners' page with executive notices, optional email           | Slices 20 and 21, on the store from slice 6. Question 4                                                                                                                                                                                                                                                                        |
| 16   | Owner and occupant visible in admin with what each grants    | [ngdpbase-addons#60](https://github.com/jwilleke/ngdpbase-addons/issues/60): once a policy names the roles, the Edit User page lists their grants instead of "No policy grants this role anything."                                                                                                                             |
| 17   | Occupants: Members Only and discussion; owners: those plus the owners' page and occupant edits | [ngdpbase-addons#60](https://github.com/jwilleke/ngdpbase-addons/issues/60), slice 12 (discussion button), slice 20 (owners' page), slice 23 (`Members Only` audience)                                                                                                                       |
| 18   | `accommodation-self` off Vault Owner                          | [ngdpbase-addons#60](https://github.com/jwilleke/ngdpbase-addons/issues/60)                                                                                                                                                                                                                                                    |
| 19   | Page audience can name owners or occupants                    | Already works: audience matches roles, and `owner` and `occupant` are roles kept by the daily sync. No build; slices 12 and 20 test it                                                                                                                                                                                         |
| 20   | Facts found live (a policy must name Owner or Occupant)       | [ngdpbase-addons#60](https://github.com/jwilleke/ngdpbase-addons/issues/60)                                                                                                                                                                                                                                                    |
| 21   | Owner's change of invoice destination needs executive approval | Slice 22                                                                                                                                                                                                                                                                                                                      |
| 22   | Admin lists of all owners and all occupants                   | Already exists: __Admin → Owners and occupants__ and the Owner and Occupant role member lists. No build                                                                                                                                                                                                                         |
| 23   | Admins keep the Home photos up to date                        | Slice 12: photos are attachments on the Home page, replaced by editing the page, no software change                                                                                                                                                                                                                           |

## Slices

Each slice is one pull request with its test first, its guide or README in the same pull request, and its own sub-issue of [#2391](https://github.com/jwilleke/ngdpbase/issues/2391) with acceptance criteria and a `Verified when:` line. Add-on slices go in `jwilleke/ngdpbase-addons` and raise `ngdpbase.minVersion` when they use something new from core.

| Slice | Repo   | What                                                                    | Items          | Issue                                                                       | Depends on                 |
| ----- | ------ | ----------------------------------------------------------------------- | -------------- | --------------------------------------------------------------------------- | -------------------------- |
| 5     | addons | Notice and event posting permissions, Events Calendar defaults          | 6, 7, 15       | [ngdpbase-addons#61](https://github.com/jwilleke/ngdpbase-addons/issues/61) | core with #2479, #2547     |
| 6     | addons | Notice store and "Post a notice" form, for residents or owners          | 6, 15          | [ngdpbase-addons#62](https://github.com/jwilleke/ngdpbase-addons/issues/62) | 5                          |
| 7     | addons | "Send to Occupants" email                                               | 6              | [ngdpbase-addons#63](https://github.com/jwilleke/ngdpbase-addons/issues/63) | 6                          |
| 8     | addons | Notices on Home and the Board Notices page                              | 2, 6           | [ngdpbase-addons#64](https://github.com/jwilleke/ngdpbase-addons/issues/64) | 6                          |
| 9     | core   | "Add an event" form for a managed calendar                              | 7              | [#2567](https://github.com/jwilleke/ngdpbase/issues/2567)                   | merged slices 2, 3         |
| 10    | core   | "On this week" list                                                     | 2, 7           | [#2568](https://github.com/jwilleke/ngdpbase/issues/2568)                   | merged slices 1, 2         |
| 11    | core   | `fairways` theme Home styles                                            | 10             | [#2569](https://github.com/jwilleke/ngdpbase/issues/2569)                   | none                       |
| 12    | core   | Home page recipe and the hand edit on the site                          | 1–5, 10, 17, 23 | [#2570](https://github.com/jwilleke/ngdpbase/issues/2570)                  | 8, 10, 11, 18, 19          |
| 13    | addons | Welcome note on approval                                                | 12             | [ngdpbase-addons#65](https://github.com/jwilleke/ngdpbase-addons/issues/65) | none                       |
| 14    | core   | iCal reader for the City feed                                           | 9              | [#2571](https://github.com/jwilleke/ngdpbase/issues/2571)                   | blocked: network access    |
| 15    | core   | Mount Vernon list and feed-down line                                    | 9              | [#2572](https://github.com/jwilleke/ngdpbase/issues/2572)                   | 10, 14                     |
| 16    | core   | Visitors' bureau events                                                 | 9              | [#2573](https://github.com/jwilleke/ngdpbase/issues/2573)                   | blocked: network access    |
| 17    | addons | "New here? Start here" page and reminder                                | 11             | [ngdpbase-addons#66](https://github.com/jwilleke/ngdpbase-addons/issues/66) | blocked: the 5 items       |
| 18    | core   | Insert: a section only signed-out visitors see                          | 1, 5, 10       | [#2574](https://github.com/jwilleke/ngdpbase/issues/2574)                   | question 2                 |
| 19    | addons | "My unit" panel                                                         | 5              | [ngdpbase-addons#67](https://github.com/jwilleke/ngdpbase-addons/issues/67) | #60, question 1            |
| 20    | addons | Owners' page with owner notices                                         | 15, 17, 19     | [ngdpbase-addons#68](https://github.com/jwilleke/ngdpbase-addons/issues/68) | 6, 8; question 4           |
| 21    | addons | Email every current owner from an owner notice                          | 15             | [ngdpbase-addons#69](https://github.com/jwilleke/ngdpbase-addons/issues/69) | 20                         |
| 22    | addons | Owner's billing change waits for executive approval                     | 21             | [ngdpbase-addons#70](https://github.com/jwilleke/ngdpbase-addons/issues/70) | #60                        |
| 23    | core   | Site settings and page edits on The Fairways                            | 6, 8, 17       | [#2575](https://github.com/jwilleke/ngdpbase/issues/2575)                   | 5, 7; question 5           |

Order to start in, one slice at a time: [ngdpbase-addons#60](https://github.com/jwilleke/ngdpbase-addons/issues/60), then 5, 6, 8 (notices usable without email), 11, 9, 10, 18 and 19 once questions 1 and 2 are answered, then 12, the first slice where Home changes for a person. 7, 13, 20, 21 and 22 follow; 14, 16 and 17 wait on what blocks them, and 15 on 14.

## Decisions made here

- One notice store for both audiences (residents on Home, owners on the owners' page), with one posting permission, `association-notice-post`. The alternative, a second store and permission for owner notices, doubles the code for no difference Jim asked for.
- The owners' page audience is `[owner, executive]`, so an executive who is not an owner can see what they post. Admins pass any audience.
- No new "occupant" label and no core change for item 19: the existing roles and audience already do it.
- The visitors section needs a core change (slice 18) rather than `audience: [anonymous]`, because admins pass every audience and would see the buyer section.

## Questions for Jim

Posted on [#2391](https://github.com/jwilleke/ngdpbase/issues/2391#issuecomment-7255185873). Each blocks only the slices named.

1. What the "My unit" panel shows and where it sits (slice 19).
2. What Home shows a signed-in account that is not an owner, an occupant or an Admin (slice 18, slice 12).
3. Whether the calendar read setting plus its own manage permission is enough for "treated like pages" (item 8; no slice until answered).
4. How owners reach the owners' page (slice 20).
5. Which board members get the Executive role (slice 23).
