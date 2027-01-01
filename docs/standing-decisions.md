# Standing decisions

This page records product and architecture decisions for ngdpbase. Each entry says what was decided, when, and where. Rules about how work is planned, reviewed and merged are not here; they are in [mjs-project-template docs/workflow.md](https://github.com/jwilleke/mjs-project-template/blob/master/docs/workflow.md).

Where a developer guide already states a decision, this page links to that guide instead of copying it.

## The site decides, ngdpbase advises

- ngdpbase does not make decisions for the people running a site. It advises only. It refuses a setting only when applying it would stop the site from operating, and then only with proper notice. Security recipes are a collection of settings offered as a place to start, not something ngdpbase dictates, because laws and regulations change too often. Decided by jwilleke on 2027-01-01 ([#3149](https://github.com/jwilleke/ngdpbase/issues/3149)).
- Host file-permission problems, such as leftover owner-only files that a shared group cannot read, are deployment and host concerns that ngdpbase does not control. ngdpbase may advise, but it does not add boot-time permission changes for a particular service-account setup. Decided by jwilleke on 2026-12-29 ([#3332](https://github.com/jwilleke/ngdpbase/issues/3332), [#3296](https://github.com/jwilleke/ngdpbase/issues/3296)).
- Backup and permission problems that come from how a host runs the sites are deployment issues, not ngdpbase defects. Decided by jwilleke on 2026-12-30.

## Encryption

- Encryption is always the site's decision, not the developers'. Every feature should be able to run unencrypted. Whether RequestManager requires an encrypted database is a site configuration setting. Decided by jwilleke on 2026-12-30.
- There is one site-wide setting for whether encryption is required, and it defaults to unencrypted operation, because key management is a barrier for family and small-business sites. There may be exceptions, such as the phr add-on. Approved by jwilleke on 2026-12-30 ([#3408](https://github.com/jwilleke/ngdpbase/issues/3408)).
- In v5, encryption is set per vault kind (general, journal, capture, and others) by an encrypt switch in `ngdpbase.system-category`. All ship off. The old v4 `ngdpbase.stores.<name>.encrypt` and `.owner` keys are ignored. The journal vault kind is owned by the journal add-on and declared unencrypted, so site config cannot turn its encryption on. A user's vault of a kind is created encrypted the first time they open it if the kind requires it, and the recovery words are shown once if they have no keys yet. Recorded 2026-11-23.
- A vault is one person's private space. A shared folder is an encrypted folder shared with a group by permission. Users see the same simple badges on their vaults. If files are still unencrypted, there is an option to encrypt them: by an admin for shared folders, and by the user for vaults. Decided by jwilleke on 2026-12-26. See [the encrypted folders guide](guides/encrypted-folders-developer-guide.md).
- Recovery words recover a lost unlock password by re-deriving the vault key and wrapping it with a new unlock password. Changing the unlock password alone does not change the words. The words are for recovery, not day-to-day checks, and stay offline. Recorded 2026-11-23.

## Vaults and sign-in

- Encrypted vaults are set up at sign-in, not when a person first tries to write. A sign-in that does not unlock the vault shows the vault indicator in the header. The "open your vault first" refusal at write time is a regression from the old single "Private" checkbox. Decided by jwilleke on 2026-12-31 ([#3463](https://github.com/jwilleke/ngdpbase/issues/3463)).
- No silent failures: when a user with an encrypted store signs in and the store stays locked, a visible "Vault locked" indicator in the header lets the user unlock later. Clicking the icon leads to the password unlock. Decided by jwilleke on 2026-12-29 ([#3343](https://github.com/jwilleke/ngdpbase/issues/3343)).
- If a user has encrypted stores, sign-in does not complete without unlocking them, or without the user confirming they will continue without access to encrypted stores. Recovery words are too harsh as that prompt. Decided by jwilleke on 2026-12-29.

## Files and uploads

- Files are assets in their own right, and attachments are going away. A file upload asks for its destination the same way creating a new page does. Uploads are never tied to a page, and their destination is never derived from a page. Decided by jwilleke on 2026-12-31 ([#3466](https://github.com/jwilleke/ngdpbase/issues/3466)).
- Every file upload, through the UI, API, MCP or import, must carry an explicit destination: a vault or the public pool. An upload with no destination is refused, never silently placed in the public pool. A vault page may still reference a genuinely public file, so the read gate must not refuse pool files used by vault pages. Decided by jwilleke on 2026-12-31 ([#3461](https://github.com/jwilleke/ngdpbase/issues/3461), [#3466](https://github.com/jwilleke/ngdpbase/issues/3466)).
- Pages and file access follow the same rules. Files may be associated with more than one page, or with no page. Assets are files and pages. Decided by jwilleke on 2026-12-28 ([#3274](https://github.com/jwilleke/ngdpbase/issues/3274)).
- Spreadsheet formula cleaning is its own site setting, through configurationManager, and it defaults to on (clean). A site can turn it off, and then spreadsheet uploads are stored unchanged. The setting's description says in plain words what cleaning does and the risk of leaving it off. Keeping the original is a separate setting: the untouched original is kept next to the cleaned copy, in the same destination and with the same read permissions, and its description says the original still contains live formulas. Files the cleaner cannot check, such as password-protected spreadsheets or parts it cannot parse, get a warning, not a refusal: the upload is accepted as it is, and the uploader is told in plain words that its formulas were not checked and why. Decided by jwilleke on 2027-01-01 ([#3527](https://github.com/jwilleke/ngdpbase/issues/3527)).

## Ownership

- The author of a page, or the creator of a file, is the owner of every asset, including public pages, shared-pool files and shared-folder pages. The same permission rules always apply to published data and indexes: vault and folder relations are shown only to those who may open them. Published JSON-LD shows the author's name, not the URN. Extend the existing index and JSON-LD rather than building new ones. Decided by jwilleke on 2026-12-31 ([#3508](https://github.com/jwilleke/ngdpbase/issues/3508)).

## Audit and identity

- Audit rows identify people by identity URN (`urn:uuid:...`), never by username. Anyone who cannot be identified, such as a failed sign-in, is recorded as anonymous with no owner. A page's owner is its front-matter author, and a restore keeps the original author. A file's owner is its creator. A refused read of a sealed-vault page is owned by the vault's owner. Decided by jwilleke on 2026-12-31 ([#3441](https://github.com/jwilleke/ngdpbase/issues/3441)). The audit rules are in [the audit developer guide](guides/audit-developer-guide.md).

## Messages to people

- Messages shown to people, including notifications, errors and banners, say what to do in plain words, with a link to the page that does it. They do not include issue references. Issue numbers stay in logs and code. Reviews enforce this. Decided by jwilleke on 2026-12-31.

## Bot and agent access

- There is one primary credential system, OAuth 2.x, rather than separate token systems. It is served by the embedded oidc-auth-server, and it is OAuth, not OIDC. Decided by jwilleke on 2026-12-20 ([#2639](https://github.com/jwilleke/ngdpbase/issues/2639)).
- Support both OAuth 2.x and Authentik bearer tokens. Policies do not branch on subject type (human, service or agent). Neither credential carries admin rights on its own; a missing authentication level fails closed. A bot can ask to do something by filing a RequestManager request. Once an admin approves it, ngdpbase executes that exact approved action and logs it. Humans are never exposed to raw tokens. Setup is checkbox-simple. Decided by jwilleke on 2026-12-24 ([#3035](https://github.com/jwilleke/ngdpbase/issues/3035)).
- RequestManager admin approvals use three buttons: Approve Once, Approve Always, and Deny. Approve Always saves a narrow standing rule scoped to the caller, the action kind, and the target or folder, never blanket admin. Every auto-executed request that uses the rule is logged, and the rule can be revoked in one click from a Standing Approvals list. Decided by jwilleke on 2026-12-24.
- After an on-page passkey prompt, a protected action, including one marked sensitive, goes through by itself instead of making the person press the button again. It still uses AuthManager's single-use replay. Approved by jwilleke on 2026-12-31 ([#3150](https://github.com/jwilleke/ngdpbase/issues/3150)).

## RequestManager and scheduled jobs

- An approved request stays open until execution confirms it is closed. A failed execution stays visible. An outsider link expires only when the request is closed, withdrawn or rejected. Decided by jwilleke on 2026-12-24 ([#2227](https://github.com/jwilleke/ngdpbase/issues/2227)).
- ISO 8601 durations such as P2D count weekday hours in the site's time zone, skipping Saturday and Sunday, and pause while waiting on the requester. Escalation times count from filing. Decided by jwilleke on 2026-12-24 ([#3032](https://github.com/jwilleke/ngdpbase/issues/3032), part of [#2227](https://github.com/jwilleke/ngdpbase/issues/2227)).
- Request priority uses HL7 FHIR RequestPriority: routine (the default), urgent, asap and stat. Only stat uses the calendar 24x7 clock. Routine, urgent and asap use the weekday-hours clock. Decided by jwilleke on 2026-12-24 ([#3032](https://github.com/jwilleke/ngdpbase/issues/3032), part of [#2227](https://github.com/jwilleke/ngdpbase/issues/2227)).
- Each request is routed to a predefined entity, a person or code, that decides who acts and can forward it. RequestManager, renamed from ReviewManager, tracks status, keeps the requester updated, handles notifications, and escalates missed service levels from configuration. A single named person can be a handler only as an email group in settings, not as an individual. Decided by jwilleke, recorded 2026-11-01.
- Scheduled jobs: catch-up is none, latest or all, and defaults to latest. "All" is capped at 12, and overflow is marked skipped and shown in admin. A failed run is retried up to 3 times by default, with backoff of 1, 5 and 15 minutes, then marked failed with an audit event. An admin can retry or pause it, and the next scheduled slot still runs. On shutdown, stop new slots, signal running jobs, and allow a grace period (`ngdpbase.jobs.shutdown-grace-ms`, default 5 seconds), then checkpoint, mark interrupted and release the lock. Manual runs are keyed separately and never mark a scheduled slot done. They respect overlap and locking, and are audited as the admin. A skipped or failed slot can be rerun under that slot's own key. SECONDLY is rejected. The minimum interval defaults to 60000 ms. A daylight-saving fall-back runs once, at the first occurrence; a spring-forward runs at the next valid time. A config rule change recomputes from now, with no catch-up for old slots. Decided in the [#1611](https://github.com/jwilleke/ngdpbase/issues/1611) gap review on 2026-10-08.
- Job libraries that need MongoDB, Postgres or Redis are not used. ngdpbase runs without those databases. Recorded 2026-11-23.

## User interface

- Improve the mobile UI with HTML5 and modern web standards rather than maintaining a native app. Decided by jwilleke on 2026-12-28 ([#3309](https://github.com/jwilleke/ngdpbase/issues/3309)).
- Plugins format lists and tables through `context.formatters` in `src/utils/pluginFormatters.ts`, not by direct imports. Use the standard helpers, such as `max` rather than `limit`. Recorded 2026-12-24 ([#2227](https://github.com/jwilleke/ngdpbase/issues/2227)).

## Platform boundaries

- ngdpbase must not depend on an outside service unless that dependency can be turned off. Integrations such as a secrets store are optional and off by default, and plain configuration and environment variables keep working. Decided by jwilleke, recorded 2026-11-21.
- Designs stay independent of the deployment platform. ngdpbase supports bare metal, Docker and Kubernetes, and does not rely on Kubernetes or any one supervisor. Recorded 2026-11-23.
- Add-ons get SQLite only through core's DatabaseManager. Each add-on registers its database in its settings and calls `openAddonDatabase()`, and gets encryption, migrations, health checks and backups from core. Each owning add-on has its own file, which dependent add-ons share. DatabaseManager refuses NFS and SMB locations. Recorded 2026-11-22.
- An add-on's config slug must exactly match the name exported from the add-on's `index.ts`, or the add-on silently gets empty config. The `ngdpbase.addons.<slug>.` prefix is stripped before the config reaches the add-on. Recorded 2026-11-23.
- [docs/guides/addons-developer-guide.md](guides/addons-developer-guide.md) is the one self-contained document an add-on developer needs to start. Recorded 2026-11-23.
- CI stays on GitHub as the merge gate, with local pre-push hooks. A self-hosted runner is not used, because the repo is public and fork pull requests would be a risk. Decided by jwilleke, recorded 2026-11-23.

## Backups

- The goal of backups is full disaster recovery: the host failed, make a new host and run restore. Decided by jwilleke on 2026-12-30 ([#3398](https://github.com/jwilleke/ngdpbase/issues/3398)).
- Restore on a fresh host runs from the command line. A fresh host takes the database key from the backup's environment file. Data for add-ons not yet installed is restored anyway. Fixing the 256 MB private-store backup limit is part of the epic. Approved by jwilleke on 2026-12-30 ([#3398](https://github.com/jwilleke/ngdpbase/issues/3398)).

## Storage defaults

- `FAST_STORAGE` always fails if it is unset. The other storage folders default to `FAST_STORAGE` when unset. Decided by jwilleke on 2026-12-24 ([#1190](https://github.com/jwilleke/ngdpbase/issues/1190)).

## Content conventions

- When pages are created or updated, set keywords, especially on new pages. Keep keywords to typically 1 and no more than 3. Read the existing keyword list before adding any. Recorded 2026-11-19.
