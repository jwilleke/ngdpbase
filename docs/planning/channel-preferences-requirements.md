# Communication channels as a profile setting: requirements

Each person chooses how the site reaches them (email, text message, in-app, others later) and consents to each channel, separately for sign-in links and for notices. This is the requirements doc for [#1533](https://github.com/jwilleke/ngdpbase/issues/1533), part of the epic [#1522](https://github.com/jwilleke/ngdpbase/issues/1522). Jim decided to build it on 2026-12-02. It states what the product does, with the decisions Jim made on 2026-12-03. It is not a design: the design doc is a separate issue, [#2628](https://github.com/jwilleke/ngdpbase/issues/2628), and waits on this doc being confirmed.

Status: draft. All eight questions are answered in [Decisions](#decisions), and the requirements below follow them.

## Prior work

Checked on 2026-12-02 against master at 4adf7a720, the open and closed issues of jwilleke/ngdpbase, and yourphr. Nothing already does this, and nothing needs redesigning. What exists, and what this builds on:

| What exists | State | What this does with it |
| --- | --- | --- |
| [NotificationManager](../managers/NotificationManager.md): in-app notices with `targetUsers`, dismissal and expiry. Email only through the instance setting `ngdpbase.notifications.escalation.*`, to holders of `admin-system` | Built. No per-person choice, no SMS | Becomes the one place that delivers a notice to a person on every channel they approved. The administrator escalation stays as it is |
| [EmailManager](../managers/EmailManager.md) and `MailProvider`: one email transport, with a failure notice and a degraded state | Built | Is the email channel's transport. Its failure handling is the model for every channel |
| [ConsentManager](../managers/ConsentManager.md): append-only records per account, `accept` as the one door, audit on every grant, "Your consents" on `/profile`. Records are about documents (a page and its version), with a `subject` for scopes tied to one thing (recovery words, remember this browser) | Built ([#1603](https://github.com/jwilleke/ngdpbase/issues/1603)). Its own doc says communication channels are a later slice of it | Holds the channel consents. No second store |
| Credentials store ([BaseCredentialsProvider](../providers/BaseCredentialsProvider.md)): kinds `email` and `sms`. An `email` row exists today, made by `AuthManager.startEmailFactorEnrolment` after the person opens a link sent to the address. No `sms` row is ever written | Email built, SMS only a kind name | Holds each verified address. The enrolment is the verification step to reuse |
| The email link as a second factor, [#1527](https://github.com/jwilleke/ngdpbase/issues/1527) and [#1532](https://github.com/jwilleke/ngdpbase/issues/1532) | Closed, built. It always sends to the enrolled email row | Reads the person's chosen sign-in channel instead of assuming email |
| `/profile` Contact details card ([profileContactDetails.ts](../../src/routes/profileContactDetails.ts)): phones are free text checked for format. Nothing proves the person receives anything there | Built | Not a channel list. The phone it holds is never used as one without verification |
| SMS and RCS transports: [#1549](https://github.com/jwilleke/ngdpbase/issues/1549) epic, [#1707](https://github.com/jwilleke/ngdpbase/issues/1707) interface, [#1547](https://github.com/jwilleke/ngdpbase/issues/1547) Twilio Messaging, [#1548](https://github.com/jwilleke/ngdpbase/issues/1548) Android gateway | Open. No SMS code exists in `src/` | This feature needs one of them to offer text messages. It does not build them |
| Twilio Verify, [#1528](https://github.com/jwilleke/ngdpbase/issues/1528) | Open. An auth provider that delivers and checks its own code, deliberately not a transport | Separate. Untouched |
| Web Push, [#1550](https://github.com/jwilleke/ngdpbase/issues/1550) | Open | A later channel. The requirements below leave room for it |
| Account recovery notices, [#1699](https://github.com/jwilleke/ngdpbase/issues/1699); YourPHR per-person channels, [yourphr#833](https://github.com/jwilleke/yourphr/issues/833) and the device reminder it serves | Open, both blocked by this | The first callers |
| Delete my account, [#2007](https://github.com/jwilleke/ngdpbase/issues/2007) | Open | Must remove what this stores |

The 2026-10-01 delivery-channel research is in [authentication.md](authentication.md#delivery-channels). It says each channel is a pluggable provider the person consents to, which R1 keeps.

yourphr#833 says "No SMS notices". [#1533](https://github.com/jwilleke/ngdpbase/issues/1533) supersedes that (Jim, 2026-09-30), so a text message is allowed for notices when the person consents and the operator offers it. Decision D8 sets what those messages may contain.

## Problem

- P1. People who do not use email cannot be reached by a sign-in link or a notice, because email is the only out-of-band channel. Evidence: #1533, "Too many people do not use email at all, so email cannot be the only way to reach someone".
- P2. A person cannot choose where notices reach them. Notices are in-app, plus email to administrators when the instance setting is on. Evidence: [NotificationManager.md](../managers/NotificationManager.md), "Email escalation", and yourphr#833, "A person cannot choose".
- P3. Nothing records that a person agreed to be messaged on a channel, for which purpose, or lets them withdraw. Agreeing to sign-in links does not mean agreeing to notices. Evidence: #1533; [#1603](https://github.com/jwilleke/ngdpbase/issues/1603), "Nothing beyond `terms` is collected without an active `explicit` or `per-use` record".
- P4. Features that must reach a person are blocked until a person-level channel exists: recovery notices (#1699), the sign-in link by the person's own channel (#1523, Jim 2026-10-02), the YourPHR device reminder. Evidence: the "Blocked by #1533" lines on #1699 and yourphr#833.
- P5. An operator pays for SMS and answers for what it sends. Today the site has no way to offer a channel only when it works, or to say what happens to people who chose it when it stops. Evidence: Jim on #1533, 2026-12-02, "this can only be implemented if the SMS or RCS messaging provider is enabled and functional".

## Requirements

Terms. A __channel__ is a way a message reaches a person: email, text message, in-app. SMS and RCS are one channel, "text message", to the person; the transport decides which carries it (D7). A __purpose__ is what the message is for: a __sign-in link__ or a __notice__. An __address__ is where a channel delivers: an email address or a phone number.

| ID | Requirement | Problem |
| --- | --- | --- |
| R1 | Channels are a registered set, not a fixed list. SMS and RCS are not separate channels (D7). Each declares its name, the purposes it can carry and whether it is available now. Adding a channel later (Web Push, #1550) changes neither the consent rules nor the profile section | P1, P5 |
| R2 | `/profile` has one section, "How we reach you", listing every channel this instance offers and, for each purpose it carries, one of: off, waiting for verification, on. A channel the instance does not offer is not shown, and the section says nothing about it | P1, P2 |
| R3 | A person adds an address by typing it. The site sends a test message to it, and the address counts only after the person proves they received it by clicking the link in that message (D3). No code is typed. For a phone number the test message is a text message containing the link. Nothing is sent to an unverified address except that verification message. The profile never turns a phone number from Contact details into a channel without this step | P3 |
| R4 | Turning a purpose on for a channel is an opt-in the person makes, off until then, never pre-ticked and never part of another consent. The screen says what will be sent, to which address, and how to stop. Consent for sign-in links does not imply notices, and the reverse | P3 |
| R5 | A consent covers one channel, one address and one purpose. Changing the address needs a new verification and a new consent | P3 |
| R6 | Each grant and each withdrawal is a record in ConsentManager (the `explicit` level of #1603): who, channel, purpose, address (by reference to its credentials row, never copied), wording version, when, how. Each is audited, and a grant that cannot be audited is refused, as every ConsentManager grant is | P3 |
| R7 | A person withdraws any consent at any time from the same section, in the same number of steps as giving it. Withdrawing the last consent on a channel keeps the verified address, so turning it back on needs no new verification; removing the address is a separate action (D5). The withdrawal takes effect before the next message: nothing is sent on that channel for that purpose after it. Records list in "Your consents" with their withdrawal | P3 |
| R8 | Only the person, for themselves, with `profile-manage`, gives or withdraws a channel consent or adds an address. A token, a share link, a proxy and an administrator are refused, as ConsentManager refuses them for terms | P3 |
| R9 | In-app is always on for notices, cannot be turned off, and needs no consent record: it is part of the service under the terms. It carries no sign-in link | P2 |
| R10 | NotificationManager sends a notice to a person on in-app and on every channel where they consented to notices. Only a notice addressed to the person and a security notice go out of band; every other notice stays in-app (D1). A caller names the person and the purpose, never a channel or an address, and no other code sends a notice to a person by an address it holds | P1, P2, P4 |
| R11 | A sign-in link goes by a channel the person consented to for sign-in links: one message to one channel per attempt, never to all at once. The channel is the person's own preference, set in the profile section of R2, among those they consented to for sign-in links (D2). The system does not fix the order. The sign-in page does not choose it either. With none available the sign-in method is shown as unavailable, as the email link is today | P1, P4 |
| R12 | The instance offers a channel only when its transport is enabled and passes a health check. While it does not, a person cannot add, verify or consent to that channel, and the site says which channel is unavailable | P5 |
| R13 | When a transport stops working after people consented, their consents stay recorded. Notices fall back to their other consented channels and in-app. A sign-in link is not sent on the failed channel and the person is offered another they consented to. The operator is told once per outage, with a count, on the admin dashboard and as a notice, as EmailManager does today for email | P5 |
| R14 | Removing an address, or withdrawing a person's last way to receive a sign-in link, is refused when the account would then have no other way in, extending the existing rule that removing the last passkey or verified email is refused | P1, P5 |
| R15 | The operator turns each channel on or off in configuration. Text messages are off by default and appear only with an enabled, healthy transport from #1549. Email and in-app have no dependency on it. The operator documentation states what a text channel costs and what registration the carrier requires | P5 |
| R16 | Every message sent, refused, throttled or failed is audited with channel, purpose and outcome. Logs name only the domain of an email address and never the full number. Sending is throttled per person and per channel, so one account cannot make the site send an unbounded number of messages | P5 |
| R17 | A message names the site, says why the person got it and how to stop it (the section on `/profile`). A notice sent off the site carries no private content of the account, only that a notice is waiting. A text-message notice contains no link: it says a notice is waiting and the person opens the site (D8). Sign-in and verification texts carry their links | P3 |
| R18 | Where a text-message transport reports a stop reply from the recipient, it withdraws consent as in R7 and is recorded as how the withdrawal happened. A stop reply withdraws every purpose on that number, sign-in links and notices both (D6). The person turns each back on from the profile | P3 |
| R19 | Deleting an account ([#2007](https://github.com/jwilleke/ngdpbase/issues/2007)) removes the person's channel addresses and leaves a withdrawal record for each consent, as ConsentManager does for terms | P3 |
| R20 | People who already enrolled an email address for sign-in links are not left without a channel when this ships. Their existing enrolled email second factor counts as consent for sign-in links by email, shown as on in the profile with the enrolment's date as the record, and the person confirms it once (D4). Email notices start off for everyone, and the person switches them on | P1 |

### Order of building

A suggestion, to be settled with the design doc, so each slice ships and can be checked alone:

1. The consent records and the profile section for email and in-app, with R3 to R9, R12, R14, R16. This needs no SMS transport.
2. NotificationManager delivering to each person's channels (R10, R13, R17), and the sign-in link reading the chosen channel (R11, R20). This unblocks #1699 and yourphr#833.
3. The text-message channel (R15, R18), once a transport from #1549 exists.

## Out of scope

- The SMS and RCS transports, throttling per number and their operator setup. They are #1549, #1707, #1547 and #1548, and this feature only uses them.
- Twilio Verify ([#1528](https://github.com/jwilleke/ngdpbase/issues/1528)), which is an auth provider that delivers its own code, not a channel.
- Web Push, Signal, Telegram and other later channels. R1 leaves room and nothing more.
- Which second factors a site offers and their order ([#1523](https://github.com/jwilleke/ngdpbase/issues/1523), `ngdpbase.auth.factors`).
- What each notice says and which events create one. [#1699](https://github.com/jwilleke/ngdpbase/issues/1699) and the YourPHR reminder own their text.
- The administrator escalation email (`ngdpbase.notifications.escalation.*`). It stays the operator's floor for admin alerts.
- Marketing or bulk messages. Only sign-in links and notices.
- Quiet hours, digests and per-notice-type choices. Not asked for. They can be added to the same section later.
- The consent framework itself ([#1603](https://github.com/jwilleke/ngdpbase/issues/1603)), already built.

## Decisions

Each was asked of Jim as one of eight questions and answered on 2026-12-03 (Slack, #clara-ops, recorded as comments on [PR 2630](https://github.com/jwilleke/ngdpbase/pull/2630)). Requirement numbers are unchanged.

- D1. Which notices leave the site. Only notices addressed to the person (a reply, an approval waiting) and security notices (a new sign-in, a changed password), for now. Everything else stays in-app. Jim, 2026-12-03. Shapes R10.
- D2. Which sign-in channel gets the message. It is a user preference in the profile, not a fixed order and not chosen only on the sign-in page. Jim, 2026-12-03. Shapes R11.
- D3. How a phone number is verified. The site sends a test message containing a link, and the person clicks it. The person types nothing back. Jim, 2026-12-03. Shapes R3.
- D4. Existing accounts. An enrolled email second factor counts as consent for sign-in links by email, shown as on and confirmed once. Email notices start off for everyone. Jim, 2026-12-03. Shapes R20.
- D5. Withdrawing the last consent on a channel keeps the verified address. Removing the address is a separate action. Jim, 2026-12-03. Shapes R7 and R14.
- D6. A stop reply means stop all: every purpose on that number, sign-in links and notices. Jim, 2026-12-03. Shapes R18.
- D7. SMS and RCS appear to the person as one "text message" channel. The transport decides which carries it. Jim, 2026-12-03. Shapes R1.
- D8. A text-message notice contains no link: it says a notice is waiting. Sign-in and verification texts keep their links. Jim, 2026-12-03. Shapes R17.

## See also

- [authentication.md](authentication.md), the planning index this belongs to
- [ConsentManager](../managers/ConsentManager.md), [NotificationManager](../managers/NotificationManager.md), [EmailManager](../managers/EmailManager.md)
