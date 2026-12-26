---
name: ChannelManager
description: The ways the site reaches a person — the channel registry, verified addresses and their consent, the carried-over sign-in addresses, the "How we reach you" section and each account's sign-in channel (#2663)
dateModified: '2026-12-06'
category: managers
code: src/managers/ChannelManager.ts
---

# ChannelManager

ChannelManager owns where messages to a person go. It is slice 2 ([#2663](https://github.com/jwilleke/ngdpbase/issues/2663)) of [#2629](https://github.com/jwilleke/ngdpbase/issues/2629); the design is [channel-preferences-design.md](../planning/channel-preferences-design.md).

It holds no address and no consent. The rows live where they already do:

- __Addresses__ are credentials rows of kind `email` (and, later, `sms`), written and read only through `AuthManager` (`addChannelAddress`, `channelAddress`, `listCredentials`).
- __Consent__ is ConsentManager records in the two subject-bound scopes `channel-signin-link` and `channel-notice`. The subject is the address row's id, so a consent never copies the address.
- __The preference__ is ChannelManager's own file (below).

## The registry

`register(provider)`, `get(id)` and `list()`. Core registers `EmailChannel` (purposes `signin-link` and `notice`; wraps `EmailManager.send`) and `InAppChannel` (`notice` only, no address, always on) from `src/channels/`. A provider's `state()` says whether it is offered now: email needs `ngdpbase.channels.email.enabled` and mail configured.

## Verifying an address

1. `sendVerification(ctx, channel, rawAddress)` is the only call that takes an address a person typed. It refuses a token, a share link or a proxy (`refused`), anything but one plain `local@domain` mailbox (`invalid`: a display name, group, comment or list would be delivered to the address inside it, past the per-destination limit and the one-account-per-address check) or a channel that is not offered (`unavailable`). Throttled requests get `throttled`. Otherwise it keeps a 32-byte token in memory for 30 minutes and sends one message, naming the site (`ngdpbase.application-name`, R17), with a link to `/profile/channels/verify?t=<token>`. A second request for the same address replaces the token.
2. `peekVerification(token)` is for the page the link opens. It changes nothing, so a mail scanner opening the link verifies nothing.
3. `confirmVerification(ctx, token)` is the Confirm button. The token is single use and bound to the account that asked; a delegated caller is refused. It writes the row through `AuthManager.addChannelAddress`. An address another account holds gets `ADDRESS_REFUSED` ("This address cannot be used. Use another."), which never names the holder.

A new row is `off` for every purpose.

## State and consent

`stateOf(username, row, purpose)` answers:

| State | When |
| --- | --- |
| `waiting` | an address was typed and its link is not confirmed yet (no row) |
| `on` | a standing consent for the purpose at the current wording; needs a usable consent folder and the wording page |
| `on-carried-over` | sign-in links only: a row accepted under earlier wording and not withdrawn (below), an `email` row written before the cutover with no record yet, or the account email (below) |
| `off` | anything else |

`setConsent(ctx, rowId, purpose, on, seen)` is the person turning a purpose on or off for one of their own rows. On calls `ConsentManager.accept` with the wording shown (`how: profile`). Off calls `withdrawOwn`. Turning sign-in links off:

- is refused with `LAST_WAY_IN` ("This is the last way into the account; add another before turning it off.") when `AuthManager.keepsWayInWithout` says the row is the last way in;
- on a carried-over row, first writes the confirm (`how: carried-over-confirm`) and then the withdrawal, so the history shows both;
- clears the preferred sign-in channel when it named the row.

ConsentManager's own checks apply to both directions: only the person, signed in, holding `profile-manage`, and audited before anything is stored.

## Carried over (migration)

Nobody who signs in by email today loses that when this ships (R20, D4; Open question 2).

- __The cutover.__ At the first start, `channels/cutover.json` (owner-only) records the instant, and a `channel-migrate` audit event records it with the count of address rows. Later starts read it and write nothing. A restore without the `channels` part has no marker and runs again. With no folder to keep it in, the cutover is the current start, so no existing address stops counting.
- __The second-factor backfill (#2721).__ An `email` second factor enrolled in v5.52.0 or v5.52.1 has no `channel-signin-link` record, so it reads off and a password alone signed in. At the first start after the fix, `channels/enrol-backfill.json` (owner-only) is written once, and for each `email` row made at or after the cutover that has no record about it and was added by the second-factor enrolment (label `Email: approve sign-ins`, or, when renamed, the label its `credential-add` audit entry holds: `AuditManager.credentialAddEntries`), `ConsentManager.recordEnrolmentConsent` records the same `second-factor-enrol` consent `recordSignInConsent` writes. A row added for notices (`Email address`) is left alone, and `stateOf` is unchanged: a missing record is still off. One `channel-migrate` event (`what: second-factor-backfill`) holds counts only: `count` recorded, `skipped` (an inactive or missing account takes no consent, so it does not hold the marker), `unresolved` (a row no `credential-add` entry names, see below) and, on failure, `failed`. A search of the audit log that fails counts the row failed, never "not a factor". If any row fails, no marker is written and the next start tries again.

  - __Skipped accounts are tried again (#2736).__ The marker holds `skippedIds`, the ids of the rows whose account was inactive or gone (ids only, no name or address). Each later start tries just those rows: an id leaves the list once its row is recorded, already has a record, is gone or turns out to be a notice row, and stays while the account is still inactive or the try fails (a failure writes a failure event). A marker with no list is read as empty. An account reactivated while the process runs is picked up at its next restart: recording it live would widen the consent door and is not done.
  - __The audit window (#2736).__ The audit provider keeps only the last 1000 lines of the live log in memory, so `credentialAddEntries` now reads the live log and every archive (`FileAuditProvider.credentialAddRead`, kept while the files do not change), and `credentialAddWindow` says how far back the log reaches: its oldest record, and `truncated` when the log is empty or a file could not be read. A row with no entry that is older than that instant, or any such row when the log is truncated, is `unresolved`. With the factor label it is recorded anyway, since a missing record means a password alone signs in, and still counted `unresolved`; with another label it is counted and not recorded. The warning says how many of each.
- __Enrolled rows.__ An `email` row written before the cutover reads `on-carried-over` for sign-in links, with its enrolment date, while the person has no record about it in `channel-signin-link` (`ConsentManager.hasRecordAbout`). It never expires. Once they confirm it or turn it off, the record decides, so one turned off stays off. Notices are never carried over.
- __A new wording.__ Raising the sign-in wording page's `version:` does not turn off a row the person had on: one accepted at an earlier version and not withdrawn (`ConsentManager.standsAbout`) reads `on-carried-over`, keeps counting as a way in and is offered a Confirm of the new wording, until they confirm it or turn it off. Otherwise a new version would silently take away a person's only email way in. Notices are asked again: they read `off` until accepted at the new version.
- __The account email.__ For an account that can sign in by email link now (`AuthManager.accountEmailLink`: the `magic-link` provider registered, the account allowed it, an email set), the account's own email reads `on-carried-over` for sign-in links while no row holds it.
- __Confirm.__ `confirmCarriedOver(ctx, which, seen)` records a real `channel-signin-link` consent, `how: carried-over-confirm`. `which` is the row id, or `account` for the account email, whose row it writes first; if the consent then cannot be recorded, `AuthManager.undoChannelAddress` takes that row back, so the account email still reads carried over. Wording seen at another version, or a delegated caller, confirms nothing. Nothing is written for anyone who does not press it: a carried-over consent is derived, never recorded on a person's behalf.

## Counting rows with no sign-in link record

`channels/` and `consent/` are owner-only, so a person who runs the site cannot read them to check #2720 after a release. `signInLinkGap()` answers from inside the app, counts only (#2723): `emailRows`, `afterCutover` (rows made after the cutover) and `afterCutoverNoRecord` (of those, rows with no `channel-signin-link` record, which email sign-in reads as off), `afterCutoverFactorNoRecord` (of those, the ones the second-factor enrolment added, which the backfill records: it reads 0 after it; a row added for notices has no record until it is turned on), `afterCutoverFactorUnresolved` (a renamed row no `credential-add` entry names, so it cannot be told from a notice address: it is not recorded, and is its own number, not a notice row), plus `cutover`. It holds no name, address or row id, and is null when the rows, the consent records or the audit log cannot be read, so a missing store never reads as zero.

An admin signed in with `admin-read` or `admin-system` opens `/api/admin/channels/signin-link-gap` on the instance (for example `https://<site>/api/admin/channels/signin-link-gap`). Anyone else gets 403; no mode or permission changes.

## The last way in

`AuthManager.isWayIn` counts an `email` or `sms` row only while `stateOf(…, 'signin-link')` is `on` or `on-carried-over`, so a notice-only address is not a way in. `AuthManager.keepsWayInWithout(username, rowId)` is the one check, used by `removeCredential` and by turning sign-in links off. It counts a password, another row that is a way in, and the account email while it signs in by email link and is not a row. A channel that is down still counts. Removing an address withdraws its consents with `address-removed`.

## Where sign-in consent is read when a link is sent

- `mayLinkTo(username, address)` is asked by `MagicLinkAuthProvider.initiate` for every account on the typed address (#2703). A row for that address needs its sign-in links on (`on` or `on-carried-over`); with no row the account email is carried over and counts. A refusal sends nothing, is audited (`channel-refuse`, `why: signin-link-off`) and looks to the caller exactly like an address nobody holds. On a shared address an account with links off is left out of the choices.
- The email second step of a password sign-in lists and sends to only the account's `email` rows whose sign-in links are on (`AuthManager.secondFactorsFor`, `sendEmailApproval`, #2702). `secondFactorsFor`, `needsSecondStep` and `stepUpTotpOffered` are therefore asynchronous.
- `recordSignInConsent(ctx, rowId)` records the sign-in consent (`how: second-factor-enrol`) for a row the person has just enrolled through `/profile/second-factor/email`; if it cannot be recorded, `confirmEmailFactorEnrolment` takes the row back.

Not yet built: choosing the target among rows by the preferred sign-in channel (`signInTarget` of the design), and the `sms` kind.

## The profile section

"How we reach you" on `/profile` (`views/_profile-channels.ejs`) shows `sectionFor(ctx)`. In-app comes first, always on. Then the carried-over account email, then each address row with its state per purpose and Turn on / Turn off, then anything waiting for its link, then the form to add an address. With more than one address on for sign-in links (on or carried over), it asks which one to prefer.

| Route | Permission | What it does |
| --- | --- | --- |
| `POST /profile/channels/address` | `account-security` (step-up) | `sendVerification` |
| `GET /profile/channels/verify?t=` | `account-security` (step-up) | the Confirm page; changes nothing; another account's link shows nothing |
| `POST /profile/channels/verify` | `account-security` (step-up) | `confirmVerification` |
| `POST /profile/channels/confirm` | `account-security` (step-up) | `confirmCarriedOver` |
| `POST /profile/channels/consent` | `account-security` for sign-in links, `profile-manage` for notices | `setConsent`; turning on needs the agreement ticked |
| `POST /profile/channels/prefer` | `account-security` (step-up) | `setSignInChannel` |

Sign-in links and the preference ask for step-up because they change where a sign-in link goes, so a stolen session alone must not be enough. Notices do not.

## Sending

`send(username, addressId, message)` takes a row id, never an address. A missing row, another account's row, or a kind with no channel is refused. Nothing but the verification message reaches an address that has no row.

## How a person wants a document delivered

`getDelivery(ctx, identifier)`, `setDelivery(ctx, identifier, methods)` and `resolveDelivery(ctx, identifier)` (#1969) keep and read one `delivery` list on the person's identity record (`email`, `mail`, both, or none), not in the preference file, so a person with an account and a person without one (`person:<uuid>`) share one code path and one place. `identifier` is the account's username or the contact's `person:<uuid>`.

- __Who sets it.__ The person sets their own; an administrator sets anyone's. The permission is IdentityManager's door (`profile-manage` on one's own record, `identity-manage` on another's), so a role that cannot edit the record cannot change the choice. A token, share link or proxy never sets it.
- __What is saved.__ `email` only while an email address is on file (the record's `email`, the account's email, or a verified email row); `mail` only while a postal address is on file, the `mailing` PostalAddress in `contactPoint` first, else the home `address`. An address with no street, or with neither a town nor a postal code, is not one. A save that cannot be met is refused, saying what to add, and writes nothing.
- __What a document does.__ `resolveDelivery` returns the methods to use now, the email and postal address to use, and `missing`, the chosen methods whose address is gone. Nothing chosen: email if there is an address, else postal mail. A chosen method whose address went missing falls back to the other method when it can. With no address at all, `methods` is empty and the caller must tell a person; nobody is skipped silently.
- Text messages are not a delivery method here.

### Where the choice is made

A person chooses on `/profile`, under "How we reach you", in "Send me documents by": a box for email and a box for postal mail. A method with no address on file is greyed out and says what to add; a saved method whose address has since gone stays ticked so the person can see and clear it. An administrator with `identity-manage` makes the same choice for another person on that person's edit page (`/admin/users/<name>/edit`, "How documents are delivered"). Both save through `setDelivery`, so the same refusals apply and the choice is stored once, on the person.

## Posting a letter, and people who cannot be reached

The site posts no letters. `requestPostalMail(ctx, identifier, doc)` and `reportDeliveryGap(ctx, identifier, doc)` (#1969) send a notice to the holders of the role named by `ngdpbase.communication.postal-mail.role` (`admin` by default; a site may name `executive` or any other role). `doc` is `{ title, link }`.

- __Posting a letter.__ `requestPostalMail` tells that role who to post `doc` to, at which postal address, with the link. It names no email address. A request gives its reader no access to the document: whoever holds the role also needs permission to open the link.
- __Cannot be reached.__ `reportDeliveryGap` runs `resolveDelivery` and tells the same role when the person has neither an email nor a postal address, and when a method they saved has lost its address (even when the other method still works). It returns what `resolveDelivery` says, so the add-on sends by `methods`.
- __Who holds the role.__ `RoleManager.holdersOf` reads the role records and their members' identity records; a contact with no account is left out. A role name is not a permission, so `PolicyDecisionPoint.usersHolding` is not used for it.
- __Nobody holds it.__ `NotificationManager.notifyRoleHolders` tells the administrators instead, and with no administrator creates nothing (a notification with no targets reaches every user, and this one holds a name and a postal address). `requestPostalMail` then returns `nobody`.

## The preference file

`getSignInChannel(username)` and `setSignInChannel(ctx, addressId)` read and write `${FAST_STORAGE}/channels/<account>.json` (`ngdpbase.channels.storagedir`). The file is 0600 in a 0700 folder, written atomically, and bound to the account's creation time, so a later account of the same name never reads it. Only the person sets their own, and only to one of their own address rows (or null); a token, share link or proxy is refused. A save keeps the file's other fields. An account named `cutover`, in any case, has no preference file, because that name is the cutover marker's.

## Deleting an account

`AuthManager.closeAccess(username, 'delete', ctx)` calls `removeAccount(username)`, which deletes the account's preference file and drops its pending verifications and its per-person send counts. The per-destination counts stay, because they are about the address. The address rows go with the account's other credentials, and their consents with `ConsentManager.removeAccount`.

## Audit, logs and throttling

Every send, refusal, throttle and failure has an audit event and a log line; a test walks each path. Events: `channel-add` (verification sent), `channel-verify`, `channel-send`, `channel-sendfail`, `channel-throttle`, `channel-refuse`, `channel-preference`, `channel-migrate`. Consent changes are ConsentManager's `consent-grant` and `consent-withdraw`.

Audit events name the channel and the row id, never an address. Logs name only an email's domain. A failed send logs the error's name only, since a relay's message can carry the address.

Verification messages are throttled in memory: per person and channel 1 a minute and 5 an hour, and per destination (a hash of the address, across all accounts) 3 a day. A restart drops pending tokens and counters, and the person asks again.

## Backup

The `channels` folder (preference files and `cutover.json`) is declared with `backupFolders()` as the optional part `channels`.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `ngdpbase.channels.storagedir` | `${FAST_STORAGE}/channels` | preference files and `cutover.json` |
| `ngdpbase.channels.email.enabled` | `true` | the email channel; also needs mail configured |
| `ngdpbase.channels.throttle.verify-per-minute` | `1` | verification messages per person and channel |
| `ngdpbase.channels.throttle.verify-per-hour` | `5` | the same, per hour |
| `ngdpbase.channels.throttle.verify-per-destination-per-day` | `3` | per address, across all accounts |

## Later

Slice 3 of [#2629](https://github.com/jwilleke/ngdpbase/issues/2629): `reach` on notices and `deliverNoticeWaiting`, `signInTarget`, and the magic link and the email approval going through it. Until then the magic link still goes to the typed account email, and the email second step of a password sign-in still uses every `email` row whatever its consent ([#2702](https://github.com/jwilleke/ngdpbase/issues/2702)); the section and the Confirm page say so. That is also why the carried-over account email cannot be turned off here yet; turning it off would not stop those links. Slice 4: the text channel, STOP, and the health probe and outage notice.

## See also

- [ConsentManager](ConsentManager.md), [AuthManager](AuthManager.md), [EmailManager](EmailManager.md)
- [channel-preferences-design.md](../planning/channel-preferences-design.md)
