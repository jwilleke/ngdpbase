---
name: ConsentManager
description: What each user has accepted — the site's terms and add-ons' documents — and asking them; append-only records per account (#1603)
dateModified: '2026-12-06'
category: managers
code: src/managers/ConsentManager.ts
---

# ConsentManager

ConsentManager owns two facts ([#1603](https://github.com/jwilleke/ngdpbase/issues/1603)):

- __The records:__ what each user accepted. One append-only file per account under `ngdpbase.consent.storagedir` (default `${FAST_STORAGE}/consent`), owner-only, through [FileConsentProvider](../providers/FileConsentProvider.md).
- __The prompts:__ which documents a user still has to accept, and asking them.

It asks for everything else. The documents are pages. The account is `UserManager`'s. The permission is the PDP's. Per-use consents stay with their owners: apps approved through `/oidc` are `OidcManager`'s, share links `ShareManager`'s. "Your consents" on `/profile` reads those from their owners and lists them beside ConsentManager's own.

## The documents

A document is a page whose front matter carries:

- `version:` what users accept. Changing it asks everyone again. An ordinary edit (same version) asks no one.
- `effective:` the date it takes effect (`YYYY-MM-DD`), shown with it.

Core's documents are `ngdpbase.consent.documents`, by page slug. It ships `terms-of-service` and `privacy-policy`, version 1, as required pages in the `system` category, so only holders of `pushed-pages-edit` (administrators, as shipped) edit them ([#2255](https://github.com/jwilleke/ngdpbase/issues/2255)). They are generic templates; each operator reviews them for their own site. The version is changed with Admin → Edit raw (`/admin/edit-raw/<page>`); the normal editor keeps front matter it does not show, so an ordinary edit leaves the version alone.

The version and date are read from the page each time (`documents(scope)`), never copied. Whether a user has accepted the current version is derived from their records and the page, so a version change clears everyone's acceptance without touching a record.

### No document

A page that is missing, or has no `version:`, is not asked for and blocks nothing. ConsentManager then needs attention (`markNeedsAttention`, shown on the admin dashboard) naming the page, until it is back. Warn, never force. The dashboard item says what to do and links to where: a missing page is restored with Required Pages Sync (`/admin/required-pages`); a core page with no `version:` links to the raw editor (`/admin/edit-raw/<page>`, which needs `page-raw-edit`) and asks for the line `version: 1` in the page's front matter, because the ordinary editor has no version field and Required Pages Sync does not add front matter to a page the site already holds. An add-on's page has no link: it is fixed by updating or reinstalling the add-on ([#2385](https://github.com/jwilleke/ngdpbase/issues/2385)).

## Methods

| Method | For |
| --- | --- |
| `documents(scope)` | the documents of `core` or an add-on's slug, as they stand now |
| `pendingFor(username, scope, subject?)` | what that user has not accepted at its current version (about `subject`, in a scope bound to one): what to ask |
| `statusFor(ctx)` | "Your consents": each document of core's and of each registered add-on, with the acceptance of the current version and the latest of any version; and each channel scope the user has a record in ([below](#communication-channels)) |
| `accept(ctx, scope, seen, how, subject?)` | record the acceptance of every pending document of `scope`; see below |
| `withdrawOwn(ctx, scope, subject, how)` | the user withdraws their own consent in a channel scope ([below](#communication-channels)) |
| `withdraw(username, scope, subject, ctx, why)` | the code that removed a consent's subject withdraws it (a remembered browser removed); never reachable from a route |
| `registerAddonDocuments(slug, { documents, paths? })` | an add-on's documents, at load ([below](#add-ons)) |
| `registeredAddons()`, `addonForPath(path)`, `allDocumentIds()` | for the consent gate and the profile |
| `removeAccount(username, ctx)` | the account was deleted ([below](#deleting-an-account)) |
| `checkDocuments()` | read every document once at start-up, so a missing one shows from boot |

## Accepting

`accept(ctx, scope, seen, how)` is the one door, used by sign-up, the prompt and the profile.

- __Only the user, for themselves.__ The context's own username is the account; there is no parameter naming anyone else. A token, a share link or a proxy (`viaToken`, `viaShare`, `viaProxy`) is refused: a proxy cannot accept for the user represented, and no administrator can accept on someone's behalf. The user must hold `profile-manage`, the permission for managing their own account (no new permission). A job context is accepted only from a request (sign-up, where the new account is the actor).
- __What they saw.__ `seen` lists each document and the version the user was shown. A pending document missing from it, or shown at another version, refuses with `ConsentChangedError`, so nobody is recorded as accepting a version they never read.
- __Recorded first.__ Each acceptance is a `consent-grant` audit record (on-failure refuse), written before the record is stored. A failed audit record refuses the acceptance and stores nothing: consent must be provable, and no record means no acceptance.
- __The record:__ `document`, `scope`, `version`, `effective`, `acceptedAt`, `account` (the account's creation time, so a later account of the same name never inherits it, [#1937](https://github.com/jwilleke/ngdpbase/issues/1937)), and `context`: who (`by`), how (`sign-up`, `sign-in`, `add-on`), the origin and the address.

## When users are asked

- __Sign-up:__ the registration form shows core's documents with a required "I accept" box and the versions shown. The new account's acceptance is recorded as it is created (`how: sign-up`). If that cannot be recorded, the account stays without one and is asked at its first sign-in. An account created from an outside sign-in is asked at once.
- __Sign-in:__ `AuthManager.completeSignIn`, the one sign-in completion step, asks `pendingFor`. With something pending it sets `session.consentPending` and returns `next: /consent?returnTo=…`, after any other step it would have taken (a pending outside identity, choosing whom to act for). Accounts that existed before this shipped have no records, so they are asked too: no grandfathering.
- __The consent gate__ (`src/middleware/consentGate.ts`, mounted after CSRF and before the add-ons) holds a session with `consentPending` to the prompt: a page, or a form sent from one, is redirected there; anything else gets a 403 through `sendApiError`, `{ success: false, error, consent }`, where `error` says what to accept ("You have terms to accept: Terms of Service, version 2.") and `consent` is the prompt's link ([#2027](https://github.com/jwilleke/ngdpbase/issues/2027)). The prompt, signing in and out, re-authentication and the documents' own pages stay reachable. Accepting clears the flag; so does finding nothing left to accept (accepted in another session). Not accepting means signing out.
- __The banner__ ([#2027](https://github.com/jwilleke/ngdpbase/issues/2027)): on every page read, the gate asks `pendingFor` for the signed-in user (core's documents, then each registered add-on they have on) and sets `res.locals.consentNotice` (`message`, `link`); the header shows it beside the passkey banner, with "Read and accept" linking to `/consent?returnTo=<this page>` (with `scope=` for an add-on). It cannot be dismissed; it goes when they accept. A user signed in when a version changed is not held, but sees it on every page and is held at their next sign-in. Not on the prompt itself, and never for an agent or app token, a proxy or a share link. Only page reads ask, and `pendingFor` reads only memory after the first time (the records are cached per user, the documents come from the page index), so the banner adds no disk reads per page.
- __Tokens keep working.__ Agent tokens, approved apps and a proxy acting for someone are never held by the gate after a terms change; only an interactive sign-in asks. A store that cannot be read asks nothing that time, with an error in the log, so a broken consent folder never locks everyone out.

## Add-ons

An add-on registers its own documents from `register()`:

```javascript
engine.getManager('ConsentManager')?.registerAddonDocuments('phr', {
  documents: ['phr-terms-of-service', 'phr-privacy-policy'],
  paths: ['/phr']
});
```

- Each id starts `<slug>-`, so an add-on cannot register core's documents or another add-on's. Only a per-user add-on (`perPerson: true`) may register: its documents guard its switch.
- The pages are the add-on's own seeded pages, with the same `version:` / `effective:` front matter.
- __Turning it on:__ `AddonsManager`'s per-user switch (`host.setEnabledForPerson`) refuses to go from off to on while any of the add-on's documents is pending, with `ConsentRequiredError`. The profile shows the documents on the add-on's card with an "I accept" box; `POST /preferences` records that acceptance first, then runs the add-ons' saves, so the switch flips only after the record exists. A switch refused for consent is reported back to the user.
- __A version change__ asks again when the user next uses the add-on, separately from core's terms: under a registered `path`, the consent gate sends a user who has the add-on on to `/consent?scope=<slug>`. Without `paths` they are asked when they next turn it on, and "Your consents" shows it as changed.
- Turning the add-on off withdraws nothing; its acceptance stays recorded.
- `core` and core's subject-bound scopes (`SUBJECT_CONSENT_DOCUMENTS`: the recovery words, the shared folders' words, `remember-browser`, `channel-signin-link`, `channel-notice`) are core's scopes: an add-on with any of those slugs is refused.

## The recovery words

A user's confirmation that they saved their 12 recovery words ([#1928](https://github.com/jwilleke/ngdpbase/issues/1928), operator decisions 2026-10-28) is a consent in the scope `recovery-words` (`RECOVERY_WORDS_CONSENT_SCOPE`). Its document is the required page `recovery-words` (Your Recovery Words), whose `version:` is the version of the wording; raising it asks everyone with encrypted vaults again.

- __One per user, not per vault.__ A user has one set of words: one KEK, wrapped by the password and by the words, and each vault's DEK under it. The record is bound to that set by `subject`, `recoveryWordsId(envelope)` (a digest of the recovery wrap, `src/utils/privateStoreCrypto.ts`): a password change keeps it, a new set of words changes it, so a new set asks again. `pendingFor` and `accept` take the subject; in this scope, with no subject there is nothing to ask and `accept` refuses.
- __Asked where the words are shown.__ The store door's confirm step, when the user's keys are first made, has the required tick "I've saved my recovery words and understand they are the only way back" (`views/_recovery-words-consent.ejs`, checked by `WikiRoutes.recoveryWordsSaved`); the step does not finish without it, nor when the wording's version changed since the form was shown. It is recorded after the commit (`how: store-door`, `WikiRoutes.recordRecoveryWordsSaved`). A record that cannot be written leaves the vault made and the reminder asks.
- __A new set of words__ ([#1925](https://github.com/jwilleke/ngdpbase/issues/1925), not built): its screen shows the same partial beside the new words, refuses without `recoveryWordsSaved(...) === 'ok'`, and records through `recordRecoveryWordsSaved` with the new envelope's id and `how: new-words`.
- __The reminder, never the gate.__ `src/middleware/recoveryWordsNotice.ts`, mounted after the consent gate, holds nothing. On a page read of the home page (`/` and the front page it lands on, `/view/<ngdpbase.front-page>`, by name or slug; operator, 2026-10-29), the dashboard (`/admin`), `/profile`, `/my/vaults`, or one of the user's encrypted vaults' pages (`/stores/<vault>`, `/vaults/<them>/<vault>/…`), a user with keys and at least one encrypted vault (`recoveryWordsState`, `src/utils/recoveryWordsConsent.ts`) who has not accepted the current version for their current set gets `res.locals.recoveryWordsNotice` (`message`, `link`). The header shows it, naming the vaults, with "I have saved them" linking to `/consent?scope=recovery-words&returnTo=<this page>`, where the tick records it (`how: reminder`). "Go back" leaves it showing. Never for a token, a share link or a proxy. Unlike core's banner it reads files (the user's `user-keys.json` and each vault's `store.json`), so it is asked on those pages only (the front-page check is one config read); an error shows no banner that time.
- __Not in "Your consents".__ `statusFor` lists core's and the add-ons' documents; the recovery-words records are kept and audited (`consent-grant` with `subject`) like any other.

## The shared folders' recovery words

An admin's confirmation that they saved the organization's 12 shared-folders recovery words ([#2124](https://github.com/jwilleke/ngdpbase/issues/2124), epic [#1775](https://github.com/jwilleke/ngdpbase/issues/1775) decision 4) is a consent in the scope `shared-folders-recovery-words` (`SHARED_FOLDERS_WORDS_CONSENT_SCOPE`). Its document is the required page `shared-folders-recovery-words` (Shared Folders Recovery Words). Core's subject-bound scopes and their documents are one map, `SUBJECT_CONSENT_DOCUMENTS` (`src/types/Consent.ts`); `SUBJECT_CONSENT_SCOPES` and `RESERVED_CONSENT_SCOPES` follow from it.

- __One set for the organization.__ The subject is the organization's set of words (`SharedFolderManager.recoveryWordsInfo().wordsId`, a digest of its recovery wrap), so a new set asks again.
- __Only the admin shown them.__ The words are shown once, to the admin who makes them on Admin → Backup ([SharedFolderManager](SharedFolderManager.md#the-recovery-words)); only that admin's acceptance counts (`sharedFoldersWordsState`, `src/utils/sharedFoldersWordsConsent.ts`, asks `pendingFor(shownTo, …)`), and `/consent?scope=shared-folders-recovery-words` offers the tick to that admin only. The record names them, the time and the wording's version.
- __Asked where they are shown.__ The words page's confirm step has the required tick (`_recovery-words-consent.ejs` with the organization's wording) beside all 12 words typed back ([#2144](https://github.com/jwilleke/ngdpbase/issues/2144)); the step does not finish without the tick, when the wording's version changed, or when the words do not match, and then nothing is saved. Recorded after the words are saved (`how: setup`, through `WikiRoutes.recordRecoveryWordsSaved`; `how: new-words` for a new set that replaces the old one, which asks again for the new set). A record that cannot be written leaves the words saved and the banner asks.
- __It gates folder keys.__ `SharedFolderManager.createFolderKey` refuses until this acceptance exists for the current set at the current version (`recoveryWordsConfirmed`). While it does not, any holder of `admin-system` may discard the set and make a new one, then confirm that themselves; a confirmed set, or one protecting folder keys, cannot be discarded (operator, 2026-10-29).
- __The banner, never the gate.__ Until the acceptance exists, holders of `admin-system` see `res.locals.sharedFoldersWordsNotice` on the home page, `/admin` and `/admin/backup` (set by the same `recoveryWordsNotice` middleware). The admin shown the words is linked to confirm (`how: reminder`); the others to Admin → Backup. Never for a token, a share link or a proxy.

## Communication channels

A user's consent to be reached at one of their addresses ([#2629](https://github.com/jwilleke/ngdpbase/issues/2629), design [channel-preferences-design.md](../planning/channel-preferences-design.md)) is a consent in one of two scopes, one per purpose, so consent to one never implies the other:

| Scope | Document (required page) | Subject |
| --- | --- | --- |
| `channel-signin-link` (`CHANNEL_SIGNIN_LINK_CONSENT_SCOPE`) | `channel-signin-link-consent` (Sign-in Links by Email or Text) | the address's credentials row id |
| `channel-notice` (`CHANNEL_NOTICE_CONSENT_SCOPE`) | `channel-notice-consent` (Notices by Email or Text) | the address's credentials row id |

- __Bound to the address row.__ The subject is the row's id, never the address: the record holds no address, and a changed address is a new row, so a new consent. `pendingFor` and `accept` take the subject; with none there is nothing to ask and `accept` refuses.
- __Granted only by `accept`__, with its checks: the user, for themselves, holding `profile-manage`; never a token, a share link, a proxy, an administrator or a job other than the user's own request. Audited first as `consent-grant` with `scope` and `subject` (on-failure refuse: nothing is stored).
- __Withdrawn by the user with `withdrawOwn(ctx, scope, subject, how)`__ (`how: profile`). It runs the same checks as `accept`, then withdraws as `withdraw` does: `consent-withdraw` first (on-failure refuse: nothing is withdrawn), then a `withdraw` line for each standing acceptance, so the history keeps both. It refuses every scope but the two channel scopes: core's terms are withdrawn by deleting the account, and the other subject-bound scopes by removing their subject. Accepting again after a withdrawal is a new `accept` line and stands.
- __In "Your consents".__ `statusFor` lists each channel scope the user has a record in, after core's documents and before the add-ons'. Each entry is one address row (`subject`) with `current`, `latest` and `withdrawals` (the `withdraw` lines about it, oldest first). Listing it by a label built from the row is the profile's job, not this manager's.
- __Not built here.__ The addresses, the profile section that turns a purpose on and off, the carried-over sign-in consent and the last-way-in check are later slices of #2629.

## Deleting an account

Withdrawing core's terms means deleting the account; there is no Withdraw button, and self-service account deletion is out of scope (an administrator deletes it). `AuthManager.closeAccess`, on delete, calls `removeAccount(username, ctx)`: a `consent-withdraw` record naming what the account had accepted, each entry with its document, scope, version and time and, in a scope bound to a subject, the subject (a channel consent's address row id) (on-failure refuse), then the file is removed. The audit log keeps the events for its retention window. If the withdraw cannot be recorded the file stays, and the account binding keeps it from a later account of the same name.

## Backup

The records folder is declared with `backupFolders()` as the part `consent` ([#1985](https://github.com/jwilleke/ngdpbase/issues/1985)), optional so a backup taken before #1603 still restores.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `ngdpbase.consent.documents` | `["terms-of-service", "privacy-policy"]` | core's documents, by page slug |
| `ngdpbase.consent.storagedir` | `${FAST_STORAGE}/consent` | the records folder |

## Later

- __FHIR `Consent`:__ no mapping yet. A record holds what a FHIR `Consent` needs (who, which policy and version, when, status); a pure mapping function, and the W3C DPV purpose codes, come when an add-on needs them.
- __Explicit consents:__ known devices (`remember-browser`) and the communication channel scopes are built, and so are the channels' addresses and their profile section ([ChannelManager](ChannelManager.md), [#2663](https://github.com/jwilleke/ngdpbase/issues/2663)). Sending notices off the site is a later slice of [#2629](https://github.com/jwilleke/ngdpbase/issues/2629).

## See also

- [security-developer-guide.md](../guides/security-developer-guide.md#consent)
- [addons-developer-guide.md](../guides/addons-developer-guide.md#terms-an-add-on-asks-users-to-accept)
- [AuthManager](AuthManager.md), [AddonsManager](AddonsManager.md)
- The end-user help page, Your Consents (`required-pages/`, slug `your-consents`)
