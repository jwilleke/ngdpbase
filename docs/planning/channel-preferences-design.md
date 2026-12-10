# Communication channels as a profile setting: design

How the site stores each person's channels and their consent, picks a channel for a sign-in link or a notice, and checks that the person owns an address. This is the design for [#1533](https://github.com/jwilleke/ngdpbase/issues/1533), tracked by [#2628](https://github.com/jwilleke/ngdpbase/issues/2628). It builds what [channel-preferences-requirements.md](channel-preferences-requirements.md) asks for (R1 to R20) under the decisions Jim made on 2026-12-03 (D1 to D8). Neither is reopened here.

Status: draft, for Jim's review. The five questions only he could answer are decided and recorded in [Open questions](#open-questions).

Written against master at `f2bfdffa5`. Code references are to that commit.

## Prior work

Checked on 2026-12-03 against master at `f2bfdffa5`, the open and closed issues and pull requests of jwilleke/ngdpbase, and `git grep` of `src/` and `docs/`. No existing design or code does this, so nothing here replaces anything:

- `git grep -il "twilio\|sms" -- src` finds only the credential kind name `sms` ([BaseCredentialsProvider.ts](https://github.com/jwilleke/ngdpbase/blob/f2bfdffa5/src/providers/BaseCredentialsProvider.ts#L34)), and comments. No code sends or receives a text message, and no row of kind `sms` is ever written.
- `gh pr list --state all --search "channel in:title"` and the issue search for "channel consent" find only [#1533](https://github.com/jwilleke/ngdpbase/issues/1533), its requirements PR [#2630](https://github.com/jwilleke/ngdpbase/pull/2630) (merged), this issue [#2628](https://github.com/jwilleke/ngdpbase/issues/2628) and the build placeholder [#2629](https://github.com/jwilleke/ngdpbase/issues/2629).
- The transports are [#1549](https://github.com/jwilleke/ngdpbase/issues/1549) and its children, open. This design uses their interface and does not build it.
- The consent store is [#1603](https://github.com/jwilleke/ngdpbase/issues/1603), built. [ConsentManager.md](../managers/ConsentManager.md) already names communication channels as a later slice of it and says the record shape and `accept` are where they go. This design takes that path.
- The only existing out-of-band address check is `AuthManager.startEmailFactorEnrolment` ([AuthManager.ts](https://github.com/jwilleke/ngdpbase/blob/f2bfdffa5/src/managers/AuthManager.ts#L4783)). The design generalises it rather than adding a second one.
- yourphr#833 and [#1699](https://github.com/jwilleke/ngdpbase/issues/1699) are the first callers and are blocked by this. [#2007](https://github.com/jwilleke/ngdpbase/issues/2007) (delete my account) is open and meets this in [Deleting an account](#deleting-an-account).

## Design in brief

1. A new manager, `ChannelManager`, owns channels. It holds the registry of channel providers (email, text message, in-app), the choice of a channel, address verification and the sending. It stores one small file per person. It does not hold consent and it does not hold addresses.
2. Addresses are rows in the existing credentials store, kinds `email` and `sms` (`sms` is the one text-message channel, D7). `AuthManager` stays the only door to that store, so `ChannelManager` calls new narrow methods on it.
3. Consent is ConsentManager records, in two new subject-bound scopes (one per purpose), the subject being the address row's id. No second consent store, and nothing is copied.
4. `NotificationManager` gains one optional field on a notice, `reach`. Without it a notice stays in-app, exactly as today. With it, `ChannelManager` sends one generic "a notice is waiting" message on each channel the person consented to for notices.
5. A sign-in link is sent to one channel: the person's preferred sign-in channel (D2), among those they consented to for sign-in links.
6. A message is a typed value built by the channel, never free text from a caller. That is what makes D8 (no link in a text notice) and R17 (no private content off the site) checkable by a test.
7. Four build slices. Slices 1 to 3 need no text transport. Slice 4 waits for one from #1549.

## Data flow

Trust boundaries are the subgraphs. The person approves at the four marked screens; nothing is sent to or consented for a person without one of them. The administrator and every token, share link or proxy are outside the line that reaches consent.

```mermaid
flowchart LR
  subgraph PERSON["The person (acts for themselves only)"]
    BR["Browser: /profile section 'How we reach you'"]
    MB["Mailbox"]
    PH["Phone: text messages"]
  end

  subgraph OUT["Outside the site (untrusted network)"]
    SMTP["Mail relay"]
    TX["Text transport (#1549): Twilio or Android gateway"]
  end

  subgraph SITE["ngdpbase process (server)"]
    RT["Channel routes: profile-manage, step-up for addresses"]
    CM["ChannelManager: registry, choice, throttle, audit"]
    AM["AuthManager: only door to credentials"]
    CS["ConsentManager: only door to consent"]
    NM["NotificationManager"]
    ML["MagicLink provider and approval page"]
    IN["Inbound text webhook: signature checked"]
  end

  subgraph HOST["Files on the host"]
    CR[("credentials store: address rows, signed with NGDPBASE_CREDENTIALS_KEY")]
    CO[("consent records, one file per account")]
    PF[("channel preference file, one per account")]
    ENV[(".env: credentials key, mail and transport secrets")]
  end

  BR -->|"APPROVE 1: add address, APPROVE 3: consent on or off, APPROVE 4: choose sign-in channel"| RT
  RT --> CM
  CM -->|"address rows only"| AM
  AM --> CR
  CM -->|"accept, withdraw, pending"| CS
  CS --> CO
  CM --> PF
  NM -->|"reach: person or security"| CM
  ML -->|"which channel for this link"| CM
  CM -->|"email message"| SMTP
  CM -->|"text message"| TX
  SMTP --> MB
  TX --> PH
  MB -->|"APPROVE 2: opens link, presses Confirm"| RT
  PH -->|"opens link, presses Confirm"| RT
  PH -->|"STOP reply"| TX
  TX -->|"signed webhook"| IN
  IN -->|"withdraw every purpose on the number"| CM
  ENV -.->|"read at start, never shown, never logged"| CM
```

Where the secrets live: the credentials key signs and checks address rows and stays in the instance `.env`. The mail relay and text transport settings stay in `.env` and configuration, as they do for email today. Verification links and sign-in links are single-use tokens held in memory, as the email enrolment link is today ([AuthManager.ts](https://github.com/jwilleke/ngdpbase/blob/f2bfdffa5/src/managers/AuthManager.ts#L4783)). The consent file holds no address, only an address row's id.

## What changes in the code

| Where | Change | Requirements |
| --- | --- | --- |
| `src/managers/ChannelManager.ts` (new) | Registry, address and verification, preference, choice of channel, send, throttle, health, STOP | R1 to R3, R5, R7 to R14, R16 to R18 |
| `src/channels/` (new) | `ChannelProvider` interface, `EmailChannel`, `TextChannel`, `InAppChannel`, message types | R1, R9, R12, R17 |
| `src/types/Consent.ts` | Two new subject-bound scopes in `SUBJECT_CONSENT_DOCUMENTS`; they join `RESERVED_CONSENT_SCOPES` by themselves | R4 to R6 |
| `src/managers/ConsentManager.ts` | `statusFor` lists the channel records; `withdrawOwn` for the person (same checks as `accept`); `removeAccount` names scope and subject | R6, R7, R8, R19 |
| `src/managers/AuthManager.ts` | `sms` rows allowed; `isWayIn` and `removeCredential` read consent; `sendEmailApproval` and the factor's availability go through `ChannelManager`; `closeAccess` calls it | R11, R14, R19, R20 |
| `src/providers/MagicLinkAuthProvider.ts` | `initiate` asks `ChannelManager` for the channel instead of mailing the typed address | R11 |
| `src/managers/NotificationManager.ts` | Optional `reach`; after saving, a fire-and-forget call, as `escalateByEmail` is today | R10 |
| `src/managers/EmailManager.ts` | None required. Optional `verify()` on `MailProvider` for the health probe | R12, R13 |
| `src/routes/channelRoutes.ts` (new), `views/_profile-channels.ejs` (new), `views/profile.ejs` | The section and its routes. The old `/profile/second-factor/email*` routes redirect to it | R2 to R4, R7 |
| `config/app-default-config.json` | `ngdpbase.channels.*` keys and the new audit event names | R15, R16 |
| `required-pages/` | Two consent wording pages; the `your-consents` help text | R4, R6 |
| `docs/managers/` | `ChannelManager.md`; updates to ConsentManager, NotificationManager; operator page on text costs | R15 |

`NotificationManager` reaches `ChannelManager` through `engine.getManager` at send time, so start-up order does not matter.

## The channel registry (R1)

A channel is a provider registered with `ChannelManager`. Adding Web Push later is a new provider; the consent rules, the profile section and the choice code do not change.

```typescript
type Purpose = 'signin-link' | 'notice';

interface ChannelProvider {
  /** 'email', 'text', 'in-app'. SMS and RCS are one channel, 'text' (D7). */
  readonly id: string;
  readonly label: string;
  readonly purposes: readonly Purpose[];
  /** What an address looks like, or null when there is none (in-app). */
  readonly addressKind: 'email' | 'phone' | null;
  /** The credentials-store kind that holds a verified address, or null. */
  readonly credentialKind: 'email' | 'sms' | null;
  /** Offered now? A false answer carries the reason, shown on /profile. */
  state(): { offered: boolean; reason?: string };
  /** A lightweight probe; absent means "healthy until a send fails". */
  health?(): Promise<{ ok: boolean; reason?: string }>;
  /** Send one typed message to one verified address row. */
  send(to: AddressRef, message: OutboundMessage): Promise<SendResult>;
}
```

- `email`: purposes `signin-link` and `notice`. Wraps `EmailManager.send`, so its failure notice and degraded state stay as they are.
- `text`: purposes `signin-link` and `notice`. Wraps the transport interface of [#1707](https://github.com/jwilleke/ngdpbase/issues/1707). The transport (Twilio Messaging, the Android gateway) is a setting. Whether it sends as SMS or RCS is its business and is never shown to the person. Audit records name the transport.
- `in-app`: purpose `notice` only. No address, no consent record, never off (R9).

`ChannelManager.send` takes an `AddressRef` (an address row's id), never a raw address string. The one function that takes a raw address is `sendVerification`, so "nothing is sent to an unverified address except the verification message" (R3) is a property of the signature, and a test pins it.

### Availability (R12)

`state().offered` is true when the operator turned the channel on and its transport is configured. `health()` runs every `ngdpbase.channels.health.interval-minutes` (default 5) through `BackgroundJobManager`. A failed probe or a failed send marks the channel unavailable; a good probe clears it.

While a channel is unavailable a person cannot add an address, verify one or turn consent on for it, and the section names it ("Text messages are unavailable right now"). A channel the operator never enabled is not shown at all (R2).

`MailProvider` has no health method today, so for email the probe is the next send. An email channel marked unavailable by a failed send keeps being tried for notices, which is what clears it again; a sign-in link is never sent into a channel marked unavailable (see [When a transport fails](#when-a-transport-fails-r13)).

## Data model

Three things are stored, in three places that already exist or are the same shape as one that does.

### Addresses: credentials rows

Each verified address is one `CredentialRecord` ([BaseCredentialsProvider.ts](https://github.com/jwilleke/ngdpbase/blob/f2bfdffa5/src/providers/BaseCredentialsProvider.ts#L36)):

| Field | Email | Text message |
| --- | --- | --- |
| `kind` | `email` | `sms` |
| `subject` | the address, lower-cased | the number in E.164, normalised with `toE164` from [phoneNumbers.ts](https://github.com/jwilleke/ngdpbase/blob/f2bfdffa5/src/utils/phoneNumbers.ts#L45) |
| `secret` | empty | empty |
| `label` | what the person calls it | what the person calls it |
| `id` | the address id; the consent subject | the same |

The store signs every row with `NGDPBASE_CREDENTIALS_KEY`, refuses a planted row, and refuses a second row with the same kind and subject. Two consequences, both unchanged from the email enrolment today: a number or an address belongs to one account on the site; and an address another account holds cannot be added. The second is answered neutrally (see [Verifying an address](#verifying-an-address-r3-d3)), so it does not say who holds it.

The row says the address is verified. It says nothing about what it may be used for. That is consent, below. This replaces the meaning of today's `email` row, which means "approves sign-ins". The carried-over rows keep working through [Migration](#migration-r20-d4).

The number on the `/profile` Contact details card is never read as a channel. Adding a text number can pre-fill the box from it, and the person still verifies it.

### Consent: ConsentManager records (R4 to R6)

Two new scopes in `SUBJECT_CONSENT_DOCUMENTS` ([Consent.ts](https://github.com/jwilleke/ngdpbase/blob/f2bfdffa5/src/types/Consent.ts#L59)), the same mechanism "Remember this browser" uses:

| Scope | Document (a required page, with `version:`) | Subject |
| --- | --- | --- |
| `channel-signin-link` | `channel-signin-link-consent` | the address row's id |
| `channel-notice` | `channel-notice-consent` | the address row's id |

One scope per purpose gives R4: consent to one never implies the other. The subject gives R5: one channel, one address (by reference, never copied), one purpose. A changed address is a new row, so a new id, so no standing consent. Raising a page's `version:` asks everyone again, as for any document.

The record is the existing `ConsentRecord` ([Consent.ts](https://github.com/jwilleke/ngdpbase/blob/f2bfdffa5/src/types/Consent.ts#L103)):

- `document`, `scope`, `version`, `effective`, `acceptedAt`: the wording shown and when.
- `subject`: the address row's id.
- `account`: the account's creation time, so a later account of the same name never inherits it ([#1937](https://github.com/jwilleke/ngdpbase/issues/1937)).
- `context`: `by` (the person), `how`, `origin`, `ipAddress`. For channels `how` is `profile` (turned on), `carried-over-confirm` (D4), and on a withdrawal `profile`, `stop-reply` (D6), `address-removed`, `account-deleted`.
- The channel is not stored. It is the address row's kind, found through the subject. That keeps the record free of anything that could go stale.

The wording pages say what will be sent, to which kind of address, how often at most, and how to stop (R4). The screen adds the address itself, read from the row at render time, so the person sees what they are agreeing to without the record holding it.

`accept` is the only way a grant is made. It records a `consent-grant` audit event first and refuses when that cannot be written, as it does for every consent (R6). Nothing in `ChannelManager` writes a consent line any other way.

### The preference file (D2)

The one fact that is neither an address nor a consent is which sign-in channel the person prefers. `ChannelManager` keeps it in `${FAST_STORAGE}/channels/<account>.json` (`ngdpbase.channels.storagedir`), with the same permissions as the rest of FAST_STORAGE (the process umask), the same shape as a consent file:

```json
{
  "account": "2026-03-01T10:00:00Z",
  "signInChannel": "<address row id>",
  "updatedAt": "2026-12-03T14:00:00Z"
}
```

`account` binds it to the account's creation time, as consent records are. The folder is declared with `backupFolders()` as the part `channels`, optional, as `consent` is ([#1985](https://github.com/jwilleke/ngdpbase/issues/1985)). An instance-wide marker file, `channels/cutover.json`, holds the instant the feature first ran (see [Migration](#migration-r20-d4)).

Not stored: pending verifications and throttle counters. Both are in memory, as the email enrolment tokens and the email-change throttle are today; a restart drops them, and the person asks again.

### What the section shows (R2)

For each address row and each purpose, `ChannelManager.stateOf(row, purpose)` returns one of:

- `off`: no standing consent.
- `waiting`: an address was typed and its verification message is out, not yet confirmed. There is no row yet, so this comes from the in-memory pending list.
- `on`: a standing consent at the current wording version.
- `on-carried-over`: see [Migration](#migration-r20-d4). Shown as on, with the enrolment date, and a Confirm button.

The first row of the section is in-app: "Notices in the site", always on, no switch.

## Who may change what (R8)

- Turning a purpose on or off, and confirming a carried-over consent: the person, for themselves, holding `profile-manage`. A token, a share link, a proxy and an administrator are refused. `accept` already checks all of this. `withdrawOwn` is new and runs the same checks, so the person's withdrawal cannot be done by someone else either. The existing `withdraw` stays for code that removed the thing the consent was about (an address removed, a STOP reply) and is never reachable from a route.
- Adding or removing an address, and choosing the sign-in channel: the same, plus the step-up the `account-security` permission already asks for ([#1525](https://github.com/jwilleke/ngdpbase/issues/1525)). These change where a sign-in link goes, so a stolen session alone must not be enough.
- The address is the person's own. There is no administrator screen that adds a channel for someone.

## Verifying an address (R3, D3)

The person types an address. Nothing is typed back afterwards.

1. `POST /profile/channels/address` with the channel and the address. Needs `account-security` step-up. The address is checked for format (a number is normalised to E.164).
2. `ChannelManager.sendVerification` makes a 32-byte random token and keeps `{ account, channel, address, expiresAt }` in memory (30 minutes, as `ENROL_TTL_MS` is today). It sends one message: a link to `/profile/channels/verify?t=<token>`. For a phone the message is a text containing that link (D8 allows it: verification texts carry their links). The send is throttled (see [Throttling](#audit-logs-and-throttling-r16)).
3. The person opens the link. A `GET` shows a page with the site name, the address and a __Confirm__ button, and changes nothing. A mail scanner, a messaging app's link preview or a carrier's filter that opens the link therefore verifies nothing. This is the pattern of the sign-in approval page ([#1019](https://github.com/jwilleke/ngdpbase/issues/1019), [#1532](https://github.com/jwilleke/ngdpbase/issues/1532)).
4. The person presses Confirm. `POST /profile/channels/verify` checks the token (single use, unexpired, same account as the signed-in person) and calls `AuthManager.addChannelAddress`, which writes the row. A person who opens the link on their phone and is not signed in there is sent to sign in and returned to the page. The row's `credential-add` audit event is the existing one.
5. The row exists. Every purpose for it is `off`. The person turns each on separately (R4).

A number or address another account already holds: the verification message is still sent, and on Confirm the add fails with "This number cannot be used. Use another." It never says who holds it, so the form cannot be used to find out. A second request for the same address replaces the first token.

## Consent on and off (R4, R7)

Turning a purpose on shows the wording page for that purpose at its current version, the address, and a tick the person ticks. Nothing is pre-ticked. The form posts the document id and version shown; a changed version refuses with `ConsentChangedError`, so nobody is recorded as accepting wording they did not see. Then `ChannelManager` calls `accept(ctx, scope, seen, 'profile', rowId)`.

Turning it off is one button on the same row. It calls `withdrawOwn`, which writes a `consent-withdraw` audit event first and then a `withdraw` line for each standing acceptance, so the history keeps both. Withdrawing the last consent on a channel keeps the address row (D5); removing the address is a separate button.

"Takes effect before the next message" (R7): `ChannelManager.send` reads the standing consent as the last step before it hands a message to the channel provider, not when the message was queued. `ConsentManager` clears its in-memory records for a person as it appends, so the read sees the withdrawal. A message waiting for a retry is checked again at each attempt. A test withdraws between queueing and sending and expects no send.

"Your consents" on `/profile` lists the channel records, with their withdrawals, beside core's. Today `statusFor` lists documents only and the subject-bound scopes are kept out of it ([ConsentManager.md](../managers/ConsentManager.md#the-recovery-words)); channel consents are the first subject-bound scope shown there, and the change is to list them by a label built from the address row (kind and the address as shown at render time).

## Choosing channels

### For a notice (R10, D1)

`NotificationInput` gets one optional field:

```typescript
/** 'person': addressed to this person. 'security': a security notice about their account. Absent: in-app only. */
reach?: 'person' | 'security';
```

- Without `reach` nothing changes: the notice is stored and shown in-app, and the administrator escalation works as today. Every existing caller keeps its behaviour, which is what D1 asks ("everything else stays in-app").
- With `reach`, `createNotification` saves the notice, then calls `ChannelManager.deliverNoticeWaiting(username, noticeId, reach)` without awaiting it. It never rejects: a failure is audited and counted.
- `reach` needs a non-empty `targetUsers` of accounts. A notice for everyone (empty `targetUsers`) with `reach` is refused, because a broadcast never leaves the site.
- The caller names the person and says `person` or `security`. It never names a channel or an address.

`deliverNoticeWaiting` then, for each of the person's address rows whose notice purpose is `on` (a notice consent is never carried over, D4), in a channel that is offered and not throttled: builds a `notice-waiting` message and sends it. One message per channel. The in-app notice already exists. A row on a channel that is unavailable is skipped, and the notice stays in-app and on the other channels (R13).

A guard test, modelled on `NotificationManager.adminNoticesGuard.test.ts`, lists the files allowed to call `EmailManager` send methods and the text transport directly. A new caller fails the test until a reviewer adds it. That is how "no other code sends a notice to a person by an address it holds" (R10) is held after this ships.

### For a sign-in link (R11, D2)

`ChannelManager.signInTarget(username)` returns the one address row to use, or null:

1. Candidates: the person's address rows with a standing `channel-signin-link` consent (or a carried-over one) whose channel is offered and not unavailable.
2. If the preference file names one of the candidates, that one.
3. Otherwise, if there is one candidate, that one.
4. Otherwise, the candidate whose consent is oldest. This is a tie-break so the person is never locked out between two choices; it is not an order of channels. The section says which one will be used.
5. No candidate: null. The sign-in method shows unavailable, as the email link does today when mail is off.

When the person turns on a second sign-in channel, the section asks which one to prefer, in the same form. Withdrawing the preferred one clears the preference.

Where it is called:

- Primary link, `MagicLinkAuthProvider.initiate`: the typed address finds the account as it does today. When it finds exactly one account, the link goes to `signInTarget` instead of the typed address, so a link for an account whose preferred channel is a text goes to the person's phone. The response to the caller is the same in every case (anti-enumeration). A typed address that matches several accounts (a shared address, [#2073](https://github.com/jwilleke/ngdpbase/issues/2073)) is sent to that address by email, as today, because the person opening it picks an account and the mailbox is the shared trust; this is a decision the reviewer can overrule (see [Decisions](#decisions-made-here)). A new account created by the link (auto-provision, [#1026](https://github.com/jwilleke/ngdpbase/issues/1026)) has no consent yet; the request form carries the wording line, and the sign-in consent for that email address is recorded when the account is created, `how: sign-up`.
- Second factor, `AuthManager.sendEmailApproval`: the pending sign-in already names the account, so `signInTarget(p.username)` picks the row. `emailSecondFactorAvailable` becomes "this account has at least one candidate". The approval page, its one-per-minute limit and its audit events (`signinapproval-*`) stay.

The link carries the same single-use token as today and the approval page is still a button, not a pre-fetchable link. The assurance of a link is AAL1 whatever carries it, so the factor reports `amr: ['email']` or `amr: ['sms']` by the channel used and never raises `aal` ([#1523](https://github.com/jwilleke/ngdpbase/issues/1523): configuration may lower a level, never raise it).

## What each channel may carry (R17, D8)

A message is a typed value. The channel renders it from fixed templates; a caller supplies no free text for an off-site message. That makes the rules below checkable.

| Message kind | In-app | Email | Text message |
| --- | --- | --- | --- |
| Sign-in link or approval link | never | link, site name, why, how to stop | link, site name, why, how to stop |
| Verification link | never | link | link (D8) |
| Notice waiting (`person` or `security`) | the notice itself, as today | "A notice is waiting on SITE." (SITE is the site name) plus the site's plain address and how to stop. No title, no body, no sign-in link | "SITE: a notice is waiting. Open the site to read it. Reply STOP to stop all texts." No link (D8), no title, no body |

- Every off-site message names the site, says why the person got it, and says how to stop: the __How we reach you__ section on `/profile` for email; STOP and the section for text. A text also carries the site name before anything else, so it can be told from any other.
- The email notice has the site's address as plain text, not a login link and not a token, so reading a notice still needs a sign-in.
- The in-app channel carries no sign-in link (R9, R17).
- The template functions take a notice's id and kind only. They have no parameter that accepts its title or message, so a private word cannot reach an off-site message by mistake. A test checks the rendered text and HTML of each kind for the absence of a URL (text notice), of the notice title and message (both), and for the presence of the site name and the stop instruction.

## STOP (R18, D6, D7)

The text transport reports an inbound message to `POST /channels/text/inbound/<transport>`. That route has no session and is exempt from CSRF; its protection is the transport's signature on the request, checked by the transport adapter before anything else runs. A request that fails the check is refused with 403 and audited as `channel-refuse`, and the route is rate-limited per source.

Then:

1. The body is trimmed and lower-cased. The stop words are `stop`, `stopall`, `unsubscribe`, `cancel`, `end`, `quit` (the set carriers and Twilio treat as stop), and the match is on the whole message. "Please stop calling" is not a stop reply and is ignored.
2. The sender is normalised to E.164 and looked up with `findBySubject('sms', number)`. Not found: nothing happens, and the log line says so with the last two digits only.
3. Found: for each of the two scopes with a standing consent on that row, `ConsentManager.withdraw(username, scope, rowId, systemCtx, 'stop-reply')`. STOP means all (D6): sign-in links and notices both, in one event. SMS and RCS are one channel (D7), so one row and one STOP cover both; the person never sees which carried it.
4. The address row is kept (D5). The section shows both purposes `off`, and the person turns each back on from the profile.
5. A START reply, or a carrier unblocking the number, changes nothing on the site: consent comes back only from the person on `/profile`. A text sent to a number whose carrier still blocks it fails; that failure is counted like any other (see [When a transport fails](#when-a-transport-fails-r13)).
6. HELP is answered by the transport with a fixed message naming the site and pointing to the section.

If the person's last way in was that text number, STOP is still honoured. The sign-in page then shows the method unavailable and the other ways in apply; the rule that refuses a person's own withdrawal (below) cannot stop a carrier's STOP, and the audit record says so. A transport that cannot report inbound STOP replies is offered for sign-in links and verification only, never for notices ([Open question 4](#open-questions), decided 2026-12-04).

## When a transport fails (R13)

- Consents stay recorded. Nothing is withdrawn by an outage.
- Notices: `deliverNoticeWaiting` skips an unavailable channel and sends on the person's others; the in-app notice is always there. A notice send to a channel marked unavailable is still tried when the channel's state is "unavailable by a failed send" and not "turned off", because that send is how email clears itself without a probe.
- Sign-in links: never sent into an unavailable channel. After the first factor, at the second-factor step, the page offers the person's other consented channels (the account is known there). On the primary page it offers nothing: naming the person's other channels to someone who has not signed in would say that the account exists and how it is reached. The person retries, or uses another way in. This narrows R13's "is offered another" to the step where the account is already proven; the reviewer can overrule it (see [Decisions](#decisions-made-here)).
- The operator is told once per outage, with a count. `ChannelManager.reportOutage(channel)` raises one `notifyAdmins` notice per outage, kept as one running count with `updateNotificationMessage` ([NotificationManager.md](../managers/NotificationManager.md#one-notice-with-a-running-count)), and sets the manager to `degraded` for the admin dashboard. The count is the sends that failed and the people with a standing consent on the channel. It is created with `escalate: false` for email, as `EmailManager` does, since email is what is failing; for text it is escalated. Email keeps its own existing notice and `ChannelManager` adds the count of affected people to it rather than posting a second one.
- Recovery clears the state and closes the count.

## The last way in (R14)

A person must not be left with no way in by their own change. Today `removeCredential` refuses to remove the last way in ([AuthManager.ts](https://github.com/jwilleke/ngdpbase/blob/f2bfdffa5/src/managers/AuthManager.ts#L2193)), and `isWayIn` decides what counts ([AuthManager.ts](https://github.com/jwilleke/ngdpbase/blob/f2bfdffa5/src/managers/AuthManager.ts#L1539)). Two changes:

- An `email` or `sms` row counts as a way in only while it has a standing sign-in consent, carried over or confirmed. Without that, a notice-only address would wrongly count.
- The same check runs before `withdrawOwn` on `channel-signin-link` and before removing an address: the result must leave at least one way in (a password, a passkey, an outside identity, or an address with a standing sign-in consent). Otherwise it is refused with "This is the last way into the account; add another before turning it off." Withdrawal by a STOP reply is not refused (above). A way in that is unavailable only because its transport is down still counts; an outage must not make a person's choices refusable.

## Migration (R20, D4)

Nobody who signs in by email link today may lose the way in when this ships.

- Existing rows are untouched. Every `email` row written before the feature first ran (that instant is `channels/cutover.json`, written once at first start and audited as `channel-migrate` with a count) is read as `on-carried-over` for sign-in links, with its `createdAt` as the date shown. Nothing is written to ConsentManager for it. A carried-over consent is derived, so no consent is recorded on a person's behalf, and the record the person sees is the enrolment's own date, as R20 says.
- Confirming it once is the person's act: `accept(..., how: 'carried-over-confirm')` writes a real record, after which the derived state is no longer used for that row. Until then it works as before. It does not expire (see [Open question 2](#open-questions), decided 2026-12-03).
- Withdrawing a carried-over consent has no standing record to withdraw, so `withdrawOwn` first writes the confirm and then the withdrawal, in one request. The history shows both.
- Email notices start off for everyone (D4). No notice consent is ever carried over.
- Rows written after the cutover have no carried-over reading. A new address starts `off` on every purpose.
- Idempotent: a second start finds the marker and writes nothing. A restore from a backup without the `channels` part treats the marker as missing and runs again, and the audit event says so; carried-over reading is derived, so running twice changes nothing.
- The account's own email address (the one `magic-link` sends to today, with no credentials row) is carried over the same way, as an on, confirmed channel that never expires, for every account that can sign in by email link ([Open question 2](#open-questions), decided 2026-12-03). D4 itself only covers enrolled rows.

### Deleting an account

[#2007](https://github.com/jwilleke/ngdpbase/issues/2007) is open; today `AuthManager.closeAccess(…, 'delete', …)` is the one step. It already removes every credentials row, which removes the addresses, and calls `ConsentManager.removeAccount`, which records one `consent-withdraw` audit event naming what the account had accepted and deletes the file. The changes for R19:

- `removeAccount`'s event lists each accepted entry with its scope and subject, so each channel consent is named in the record that remains. Today it lists document, version and time only ([ConsentManager.ts](https://github.com/jwilleke/ngdpbase/blob/f2bfdffa5/src/managers/ConsentManager.ts#L493)).
- `closeAccess` also calls `ChannelManager.removeAccount(username)`, which deletes the preference file and clears pending tokens and counters for the account.
- Pending verification links die with the account: the token check reads the account's creation time.

## Audit, logs and throttling (R16)

Every send, refusal, throttle and failure is audited. New event names, added to `ngdpbase.audit.events` so the generated names file includes them:

| Event | When |
| --- | --- |
| `channel-add`, `channel-verify` | verification message sent; address confirmed (the row's own `credential-add` also fires) |
| `channel-send` | a message handed to a transport; names channel, purpose, kind and outcome, never the address |
| `channel-sendfail` | the transport refused or failed |
| `channel-throttle` | a message not sent because of a limit |
| `channel-refuse` | a request refused: bad signature, no consent, unavailable channel |
| `channel-stop` | a STOP reply processed: purposes withdrawn |
| `channel-preference` | the preferred sign-in channel changed |
| `channel-outage`, `channel-migrate` | an outage began or ended; the cutover ran |

Consent grants and withdrawals use the existing `consent-grant` and `consent-withdraw`.

Logs name only the domain of an email address (`emailDomain`, as EmailManager does) and, for a phone, the last two digits. A full number or address never reaches a log line, an audit event or an error message.

Throttles, per the existing style (in memory, settings under `ngdpbase.channels.throttle.*`). The numbers are proposed defaults, tunable by the operator:

| Limit | Default |
| --- | --- |
| Verification messages, per person and channel | 1 per minute, 5 per hour |
| Verification messages, per destination across all accounts | 3 per day |
| Notices, per person and channel | 20 per hour |
| Sign-in and approval links, per person and channel | the existing 1 per minute |
| Text messages of any kind, per person | 30 per day |

A throttled notice stays in-app. A throttled link is not sent, audited, and the caller sees the same response as for a send. The per-destination limit stops one person using several accounts to make the site text a stranger; it keys on a hash of the destination, in memory.

## Operator settings (R15)

| Key | Default | Meaning |
| --- | --- | --- |
| `ngdpbase.channels.email.enabled` | `true` | the email channel; also needs mail configured |
| `ngdpbase.channels.text.enabled` | `false` | the text-message channel; also needs a transport from #1549, enabled and healthy |
| `ngdpbase.channels.text.transport` | none | which transport, by the name #1549 gives it |
| `ngdpbase.channels.storagedir` | `${FAST_STORAGE}/channels` | preference files |
| `ngdpbase.channels.health.interval-minutes` | `5` | the probe |
| `ngdpbase.channels.throttle.*` | the table above | limits |

Email and in-app depend on nothing from #1549. The operator documentation for the text channel states the cost per message, the US A2P 10DLC registration or verified toll-free number the carriers require, and the Android gateway's limits, from [authentication.md](authentication.md#delivery-channels).

## Security

What an attacker would try, and what covers each. Each row has a test in [Tests](#tests) unless it says otherwise.

| Threat | Mitigation |
| --- | --- |
| Someone else grants or withdraws a person's consent | `accept` and `withdrawOwn` refuse a token, share link, proxy and administrator, and need `profile-manage` (R8) |
| An attacker with a stolen session adds their own number and redirects sign-in links | Adding an address and choosing the sign-in channel need step-up. A `security` notice goes to the person's other consented channels when an address is added or the preference changes |
| Using the verification form to text a stranger | One message per request; limits per person and per destination; the message is generic; the wording says how to stop; the stranger's STOP withdraws nothing on any account because the row does not exist until Confirm |
| Mail scanners or link previews confirming an address, or approving a sign-in | `GET` shows a page, `POST` acts, and the token is bound to the signed-in account |
| Sign-in page used to flood a victim's phone | The same response whether or not an account exists; link only to a consented, verified address; the existing per-address limit, the per-person daily cap |
| Forged inbound STOP withdrawing someone's consent | The transport's signature is checked before the body is read; failures are refused, audited and rate-limited. A forged STOP could only turn a channel off, never on |
| A private word in an off-site message | Typed messages built from fixed templates with no free-text slot; a test on each kind |
| A recycled phone number receiving a former owner's links | A text link never raises assurance above AAL1. A text number is re-verified every 12 months, and a text sign-in link is refused until it is; the person is told at the next sign-in by another way ([Open question 5](#open-questions), decided 2026-12-04). Slice 4 builds it and its test. |
| Address or number in logs or audit | Domain only, last two digits only; a test greps the audit and log output of a full run for the test addresses |
| A planted credentials row of kind `sms` or `email` | The existing signature check refuses it; a row that fails is quarantined, as today |

## Tests

Written and committed first, each seen failing, per the red-then-green tenet. Each is a test file named for the area it pins; names are indicative.

- `ConsentManager.channels.test.ts`: the two scopes need a subject; accept refuses a token, share link, proxy, administrator and a job context; a failed audit write refuses and stores nothing; withdraw then accept again stands; `statusFor` lists channel records with withdrawals; `removeAccount` names scope and subject. (R4 to R8, R19)
- `ChannelManager.addresses.test.ts`: verification token is single use, expires, binds to the account, is replaced by a second request; a `GET` of the link changes nothing; nothing is sent to an address with no row except the verification message; adding a number another account holds gives the neutral refusal and does not say who holds it; the per-person and per-destination limits. (R3, R16)
- `ChannelManager.choice.test.ts`: notices go to in-app and every notice-consented channel, one message each; no `reach` sends nothing off-site; an empty `targetUsers` with `reach` is refused; sign-in choice by preference, by single candidate, by tie-break, none; an unavailable channel is skipped; withdrawal between queueing and sending sends nothing; a shared address is mailed to the typed address. (R10, R11, R13)
- `ChannelManager.content.test.ts`: text notice has no URL; no off-site notice has the title or message; sign-in and verification texts have their link; each message names the site and how to stop. (R17, D8)
- `ChannelManager.stop.test.ts`: each stop word withdraws both purposes on the number; "please stop" does not; an unknown number does nothing; START re-enables nothing; a bad signature is refused; SMS and RCS arrive as one channel. (R18, D6, D7)
- `AuthManager.lastWayIn.test.ts`: removing an address or withdrawing sign-in consent is refused when it would leave no way in, allowed when a password, passkey or another consented address remains; a notice-only address is not a way in; a STOP reply is not refused. (R14)
- `ChannelManager.migration.test.ts`: a pre-cutover email row reads as carried over, shows its enrolment date, works for a link; confirm writes a real record; withdrawing it before confirming writes both lines; a second start writes nothing; post-cutover rows are off; no notice consent is carried over. (R20, D4)
- `NotificationManager.reach.test.ts` and a guard test on direct senders. (R10)
- `e2e/channels.spec.ts` (Playwright, with a fake mail relay and a fake text transport): add an email, open the link, press Confirm, turn on notices, receive the generic message, turn it off, and receive nothing. Add a text number, STOP, see both purposes off.
- Observability: every send, refusal and failure has an audit event and a log line; a test asserts the outage notice is raised once and updated, not repeated (R13, R16).

## Build plan

Each slice ships alone and can be checked alone. Sizes follow the calibration of coding-agent runs in the `estimating-work` skill: a feature with a database change and tests took 8 to 10 minutes, a new UI with persistence 11, a review-fix round on a feature 8 to 11. CI is the CI workflow of this repo: 5 successful runs on 2026-12-03 took 1133 to 1381 seconds (19 to 23 minutes) each; the Markdown Lint run took 20 to 27 seconds. Review turnaround is Jim's and unknown: there is no history of reviews of work this size.

| Slice | Contents | Requirements | Agent | CI per push | Review |
| --- | --- | --- | --- | --- | --- |
| 1. Consent scopes | The two scopes and wording pages; `withdrawOwn`; `statusFor` lists them; `removeAccount` names scope and subject; tests first | R4 to R8, R19 (part) | 10 to 12 min | 19 to 23 min | about 300 lines, 7 files, no local test, 0 decisions, 1 to 2 rounds |
| 2. Addresses, preference and the section (email and in-app) | `ChannelManager`, registry, `EmailChannel`, `InAppChannel`, address verification, preference file, last-way-in change, migration, routes, profile section, audit events, throttles, `channels.*` config, docs | R1 to R3, R5, R7, R9, R12, R14, R16, R20 | 30 to 40 min (three feature-with-tests units plus a UI) | 19 to 23 min | about 1,500 lines, 20 files, a local run of the section advised, 1 decision (Open questions 1 and 2), 2 to 3 rounds |
| 3. Delivery | `reach` on notices, `deliverNoticeWaiting`, `signInTarget`, magic link and approval go through it, message templates, outage notice, guard test | R10, R11, R13, R17 | 20 to 25 min | 19 to 23 min | about 700 lines, 9 files, no local test, 2 decisions (Open questions 3 and the shared-address decision), 2 rounds |
| 4. Text channel | `TextChannel` on the #1707 interface, inbound STOP route, text throttle, operator documentation | R15, R17 (text), R18 | 15 to 20 min, after #1549 has a transport | 19 to 23 min | about 500 lines, 8 files, a local run with a fake transport, 2 decisions (Open questions 4 and 5), 2 rounds |

Total agent time 75 to 97 minutes over four slices; the CI wait per push is the long part, 19 to 23 minutes each, and the review turnaround is Jim's. Slices 1 to 3 unblock [#1699](https://github.com/jwilleke/ngdpbase/issues/1699) and yourphr#833 without a text transport. Slice 4 waits for [#1549](https://github.com/jwilleke/ngdpbase/issues/1549).

The ordering differs from the requirements' suggestion in one place: the carry-over (R20) moves into slice 2, with the section, because the section is what shows and confirms it, and the last-way-in change in slice 2 cannot ship without it.

What could go wrong, and the check that says it worked, per slice:

- Slice 1: a consent line for a channel without a subject. The scope refuses it; the test pins it.
- Slice 2: the changed `isWayIn` locks someone out. The migration test runs the pre-cutover fixture; the last-way-in test runs both outcomes.
- Slice 3: a notice leaks content off-site. The template functions have no slot for it, and the content test checks every kind.
- Slice 4: the transport's inbound shape differs from #1707's draft. The adapter is the only place that reads it; the STOP test uses the adapter's own fake.

Build sub-issues, one per slice, are filed as sub-issues of [#2629](https://github.com/jwilleke/ngdpbase/issues/2629) before this pull request is marked ready.

## Decisions made here

Calls made without asking, that Jim may make differently. The alternative is named.

- A shared address (several accounts on one email, [#2073](https://github.com/jwilleke/ngdpbase/issues/2073)) gets the link by email to the typed address, ignoring each account's own preference. Alternative: refuse the link. Chosen because the person who opens it already picks the account, and refusing would lock out households sharing a mailbox today.
- An address row is a verified address with no use attached; use is consent alone. Alternative: a new credential kind for channel addresses, which would keep `email` meaning "approves sign-ins". Rejected because the same address would be two rows, and "address by reference to its row" would point at one of two.
- The primary sign-in page never offers another channel after a failure; only the second-factor step does. R13 says "the person is offered another"; on the primary page that would disclose an account and how it is reached to someone not yet signed in.
- The verification link opens a page with a Confirm button rather than verifying on open. D3 says click a link; a link preview would otherwise verify any number it is sent to.
- Adding an address and choosing the sign-in channel need step-up; turning a notice on or off does not. A stolen session must not redirect sign-in links, but it can already read the notices.
- The carried-over consent is derived and never written for the person. Alternative: write it at upgrade. Rejected because the one door for grants is the person's `accept`.

## Requirements traced to this design

| Requirement | Where |
| --- | --- |
| R1 channels are a registered set | [The channel registry](#the-channel-registry-r1) |
| R2 the profile section and its states | [What the section shows](#what-the-section-shows-r2), [What changes in the code](#what-changes-in-the-code) |
| R3 verification by link, nothing sent to an unverified address | [Verifying an address](#verifying-an-address-r3-d3), the `AddressRef` signature in [The channel registry](#the-channel-registry-r1) |
| R4 opt-in, never pre-ticked, per purpose | [Consent](#consent-consentmanager-records-r4-to-r6), [Consent on and off](#consent-on-and-off-r4-r7) |
| R5 one channel, address and purpose | [Consent](#consent-consentmanager-records-r4-to-r6) (the subject is the address row's id) |
| R6 recorded, audited, refused without audit | [Consent](#consent-consentmanager-records-r4-to-r6) |
| R7 withdraw at any time, address kept, effect before the next message | [Consent on and off](#consent-on-and-off-r4-r7) |
| R8 only the person, for themselves | [Who may change what](#who-may-change-what-r8) |
| R9 in-app always on | [The channel registry](#the-channel-registry-r1), [What the section shows](#what-the-section-shows-r2) |
| R10 notices to in-app and consented channels, callers name no channel | [For a notice](#for-a-notice-r10-d1) |
| R11 sign-in link by one preferred channel | [For a sign-in link](#for-a-sign-in-link-r11-d2) |
| R12 offered only when enabled and healthy | [Availability](#availability-r12) |
| R13 outage keeps consent, falls back, tells the operator once | [When a transport fails](#when-a-transport-fails-r13) |
| R14 last way in | [The last way in](#the-last-way-in-r14) |
| R15 operator settings, text off by default | [Operator settings](#operator-settings-r15) |
| R16 audit, logs, throttling | [Audit, logs and throttling](#audit-logs-and-throttling-r16) |
| R17 what a message carries | [What each channel may carry](#what-each-channel-may-carry-r17-d8) |
| R18 STOP withdraws all | [STOP](#stop-r18-d6-d7) |
| R19 account deletion | [Deleting an account](#deleting-an-account) |
| R20 existing accounts keep a way in | [Migration](#migration-r20-d4) |

D1 is in [For a notice](#for-a-notice-r10-d1), D2 in [For a sign-in link](#for-a-sign-in-link-r11-d2) and [The preference file](#the-preference-file-d2), D3 in [Verifying an address](#verifying-an-address-r3-d3), D4 in [Migration](#migration-r20-d4), D5 in [Consent on and off](#consent-on-and-off-r4-r7), D6 and D7 in [STOP](#stop-r18-d6-d7) and [The channel registry](#the-channel-registry-r1), D8 in [What each channel may carry](#what-each-channel-may-carry-r17-d8).

Every requirement R1 to R20 traces to a section. Two had a gap that needed Jim, not a design, and he closed both on 2026-12-03: R11 did not say what a person with no email types on the sign-in page (an email address or a username, Open question 1), and R20 covered enrolled rows but not the account email that magic-link sign-in uses (carried over, Open question 2).

## Open questions

All five questions are decided by Jim. Each entry keeps the question and the recommendation he adopted, with the date he answered. Slices 2 to 4 build to these answers.

1. Sign-in page identifier. A person with no email cannot ask for a link: the page takes an email address. What may they type? Recommended: an email address or a username. Not a phone number, because anyone could then type a stranger's number and make the site text it (a cost and a harassment route); the link still goes to the person's own preferred channel. Needed for P1 to be solved for someone who has no email at all, and decided before slice 3.
   Decided by Jim 2026-12-03: an email address or a username, as recommended. Not a phone number.
2. The account email. Magic-link sign-in sends to the account's own email, which has no credentials row, so under R4 and R11 every magic-link user would lose their sign-in at upgrade. D4 carries over only enrolled email rows. Recommended: carry the account email over the same way, for every account that can sign in by email link, shown as on with a Confirm, and never expiring. The alternative is that each of those people turns it on first, which locks out anyone who does not know to. Decided before slice 2.
   Decided by Jim 2026-12-03: carry the account email over as an on, confirmed channel that never expires, as recommended.
3. Security notices for a person with every notice channel off. D1 sends security notices (a new sign-in, a changed password) off-site, but R10 sends only on channels the person consented to for notices. A person who never turned a notice channel on gets security notices in-app only, which an attacker holding the account will not show them. Recommended: keep consent as it is, and have the section say so. Do you want a security notice to reach the account's email even without notice consent? That is a change to R4, so it is yours to make.
   Decided by Jim 2026-12-03: keep consent as it is (R4 unchanged); the section says so, as recommended.
4. A transport that cannot report STOP replies. The Android gateway may not report them. Recommended: a transport that cannot report STOP is offered for sign-in links and verification only, never for notices, so we never keep texting a number that has stopped without knowing. Or offer it for both with the failure count as the only signal.
   Decided by Jim 2026-12-04: recommendation adopted. A text transport that cannot report STOP replies is offered for sign-in links and verification only, never for notices.
5. Re-verifying a text number. Numbers are recycled; a new owner of an old number could receive a former owner's sign-in links. Recommended: a number is re-verified every 12 months, and a text sign-in link is refused until it is, with the person told at the next sign-in by another way. Or never re-verify, accepting the risk.
   Decided by Jim 2026-12-04: recommendation adopted. A text number is re-verified every 12 months, and a text sign-in link is refused until it is; the person is told at the next sign-in by another way.

## See also

- [channel-preferences-requirements.md](channel-preferences-requirements.md), the requirements this builds
- [authentication.md](authentication.md#delivery-channels), the planning index and the channel research
- [ConsentManager](../managers/ConsentManager.md), [NotificationManager](../managers/NotificationManager.md), [EmailManager](../managers/EmailManager.md)
