# Changelog

All notable changes to ngdpbase will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Planned

- Future enhancements

## [5.70.69] - 2027-01-02

### Fixed

- __#3544__: Referring Pages and App Health now see wiki links with commas in the name, such as `[2,582,024 BCE]` and `[9701 BCE|9,701 BCE]`. The link graph read links with its own copy of the link pattern, which left out the comma; it now uses the parser's `wikiLinkPattern()`, and one function reads the links for both the full rebuild and a save. The graph skips what is not a shared page: `[{ATTACH}]` plugins, `[^1]` footnote markers, `mailto:`, bare `#anchors`, InterWiki references and `[store/Title]` vault links (a private page still records its own). A target is trimmed and loses its `#section`. Links an escaped bracket, a task marker or a `[!NOTE]` marker used to count now do not. The graph is rebuilt at start, so the restart after this release picks up the comma links with no migration.

## [5.70.68] - 2027-01-02

### Fixed

- __#3558__: App Health "Page file compliance" no longer lists shipped pages whose `system-category` is `system` or `documentation`; the check itself is unchanged and still covers them (the list filters with `isExemptCategory`), and a test runs it over every file in `required-pages/` and expects zero problems. Shipped pages that were not NCM are converted. The shipped `Metrics` page (imported from JSPWiki) is removed: on a site that has no `metrics` page, a browser without admin rights at `/metrics` now gets 403 instead of a redirect to it. The `/metrics` handler moved from `app.ts` to `src/routes/metricsRoute.ts` unchanged, with tests for the 403, redirect, admin and 503 answers.

## [5.70.67] - 2027-01-01

### Changed

- __#3306__: with `ngdpbase.files.storage=records`, `FileManager.search` no longer scans the public pool or the vaults. Its pool is the page path's listing (the walk `list` uses) plus the shared folders' files; the matching rule, the filters and the empty-text result are unchanged. A PDF's text is found through the page search index: `SearchManager.searchFileIds(ctx, text)` returns the uuids of file documents, asked for files only before any limit, from the shared index and the requester's own vaults' indexes. The asset row comes from the record's front matter (`FileManager.recordAsAsset`). `searchWithContext` and `advancedSearchWithContext` take `kind: 'file' | 'page'`; the All-sources route and the export ask for pages only and drop a `files/{uuid}` page hit the file search returned, so a file is listed once. With the flag at `legacy` the scan is unchanged.

## [5.70.66] - 2027-01-01

### Planned

- Future enhancements

## [5.70.65] - 2027-01-01

### Fixed

- __#3307__: deleting a file record removes its search document. `PageManager.deleteFileRecord` calls the shared-index reconcile, which removes `files/{uuid}` from the shared index, or the document from the vault's own index; a failed index step is logged and does not fail the delete. `PageManager.isSharedIndexable('files/{uuid}')` is true only when a public record exists (`publicFileRecordExists`, an in-memory set the page provider fills from its directory listing, no file opened) and no page holds the name, so the warm-start purge drops a document whose record is gone. `VersioningFileProvider`'s fast start (a usable `page-index.json`) fills that set too, with one non-recursive listing of the pages directory, so the purge keeps every live public file. The per-store pass (boot, or the owner's unlock) removes a `kind: 'file'` document in a vault's own index whose record is not listed.

## [5.70.64] - 2027-01-01

### Added

- __#3431__: Admin → Backup → __Change the database key__ stages the databases of a stored backup under the new key, through `BackupManager.startRestore` with `keyChange` and `DatabaseManager.changeDatabaseKey`. It needs `config-manage`, the typed site name, and refuses a proxy, token or share context. The new key is read only from `NGDPBASE_DATABASE_KEY_NEXT`, never from the request. The procedure is in `docs/admin/Backups.md`. Refs #3156.

## [5.70.63] - 2027-01-01

### Added

- __#2166__: an uploaded `.xlsx` or `.ods` has its formulas replaced by their values before it is kept, as a CSV cell already starts with `'`. Two vetting-only shims, `core.xlsx` and `core.ods`, read the archive with `readZip` and write it back with `packZip` (an ODS `mimetype` entry stays first and stored); there is no new dependency. A plain number stays a number (`-5` too), any other cached value becomes an inline string (with a leading `'` when it starts with `= + - @`), a formula with no cached value leaves an empty cell, and ODS `table:formula` and `office:formula` are removed with the displayed value kept. An `.xlsx` that had formulas also loses its calculation chain, which would make Excel offer a repair. A file with no formula is kept as the bytes given. A file that is not a zip, a part that is not well-formed XML or has a document type, and an archive with a member `readZip` leaves out are refused. Text and attribute values are written back as they were read, so a character reference such as `&#10;` keeps its form, and an inline string that replaces a cached value goes before a cell's `extLst`. Each refusal ends with what to do (re-save the file and upload it again). The note counts formulas only. `readZip` gains an `omitted` list and `packZip` a `stored` entry flag.
- __#2166__: two site settings for `.xlsx` and `.ods` uploads. `ngdpbase.import.engine.spreadsheet.clean-formulas` (default __true__): set to `false` and a spreadsheet is stored exactly as uploaded, with no cleaning and no warning, and then live formulas, and links to data outside the file, can run when someone opens it. `ngdpbase.import.engine.spreadsheet.keep-original` (default __false__): set to `true` and a cleaned spreadsheet's untouched upload is kept beside the cleaned copy, in the same place and readable by the same people, as `<name> (original).<ext>`; it still has its formulas. The upload answer and dialog say where the original is kept; when its name is taken, the cleaned copy is kept and the uploader is told the original was not. A file the cleaner cannot check (password-protected, or a part it cannot parse) is now kept as it is with a plain-words warning in the upload answer, the dialog and the upload's audit record, instead of being refused.

## [5.70.62] - 2027-01-01

### Added

- __#1344__: importing a JSPWiki page converts a Haddock `%%accordion` block (with `%%tab-Name` panes inside `%%accordion`) into the Tabs plugin in accordion mode, and Haddock tabs and pills keep their panes. The accordion renders native `<details>`/`<summary>` panes with no ids (#3309); the summary keeps the browser's open and closed marker; the tabs group id comes from `crypto.randomBytes`, not `Math.random` (CodeQL alert 410). Other Haddock styles are not converted yet.

## [5.70.61] - 2027-01-01

### Fixed

- __#3548__: `npm run files:migration:dry -- --as-group-member` and `npm run files:migration:copy -- --dry --as-group-member` now run for an operator in the site's group with no `sudo`; an account outside the group is still refused, and the server never takes this path. The PUID/PGID refusal from these scripts names the flag. `files:migration:copy` now needs `--apply` for a real copy (`--apply --as-group-member` for a group member); without `--dry` or `--apply` it is refused.

## [5.70.60] - 2027-01-01

### Fixed

- __#3308__: a search hit for a file opens the file. Its link was a page link that returned 404 for a public file. A file's search document now carries `kind: 'file'`, set by the indexer from the file-save path alone, in the shared index and in a vault's own index; the hit's link is `/view/files/{uuid}` in the search page, the asset picker and the search plugin. An index saved before this change is marked at the next start, with no record read, and a vault's index repair keeps its file documents.

## [5.70.59] - 2027-01-01

### Changed

- __#3542__: `/view/app-health` Page file compliance no longer flags more than 3 user-keywords or `system-category: General`. The shared checker (`src/utils/pageCompliance.ts`) drops both rules, so `scripts/check-metadata-compliance.ts` stops reporting them too. A non-array `user-keywords` is still flagged.

## [5.70.58] - 2027-01-01

### Added

- __#1859__: `npm run files:migration:copy` copies the old attachment pool into file records in the public place, and the operator's own unsealed vaults into the same vaults, next to the originals (slice 5 of #1851). Names and owners come from the plan the dry run reports. A second run copies only what is not yet copied, and a record whose bytes are gone is written again. Another person's vault and a sealed vault are skipped and listed, never written to the public place, and the report says the site is not ready to switch while any is listed. `--dry` plans without writing, `--as <name>` names who runs it. The start and end of a run are audited as `file-migration-copy` by identity `@id`. Copied public records are not search-indexed until the site reindexes.

## [5.70.57] - 2027-01-01

### Changed

- __#3466__: every file upload path (the Upload file dialog, `POST /files/upload`, the MCP upload tools, `AssetProvider.store`, and imports) now requires an explicit destination (a writable vault, a shared folder, or the public pool) and refuses uploads with no destination rather than falling back to the public pool. Removed `FileManager.placeForPageUpload`. The Upload file dialog asks "Where does it go?" with encryption state like the new-page form, never deriving a destination from a page. Public files linked from vault pages remain readable. The Import Pages form and both import routes require `filePlace`, and Convert to NCM (admin page and editor) asks where to store remote and embedded images and refuses the conversion without a destination when there are any.

## [5.70.56] - 2027-01-01

### Removed

- __#3478__: six one-off scripts that nothing ran and that sat outside the TypeScript project: `configurationmanage-get-config`, `analyze-test-pages`, `validate-pages`, `performance-test`, `test-mcp-bulk-upload` and `fix-page-index-editor`. Git history keeps them. The two ConfigurationManager guides, `PROJECT-STRUCTURE.md`, `storage-developer-guide.md` and a comment in `baseline-profile.sh` no longer name them, and `NOT_YET_IN_PROJECT` is down to three scripts.

## [5.70.55] - 2027-01-01

### Added

- __#3495__: the footer, admin dashboard and admin System Information show the build commit beside the version, linked to the commit on GitHub; GET /api/version returns the version and commit.

## [5.70.54] - 2027-01-01

### Fixed

- __#3477__: encrypting a vault, or creating an encrypted store, from a passkey sign-in no longer ends in a 403 "Password sign-in needed" with a Login button that does nothing. The door and its seal step ask for the account password there; a right password opens the session's key handle (and unlocks a key already on disk), and a wrong one writes nothing and leaves the session without a handle. New recovery words (`/my/vaults/recovery-words`) still need a password sign-in.

## [5.70.53] - 2027-01-01

### Fixed

- __#2383__: the page footer shows the site name and version in bold. The footer page wrapped them in `**` inside an HTML block, where Markdown is not parsed, so the asterisks showed on every page. It now uses `<strong>`.

## [5.70.52] - 2027-01-01

### Changed

- __#3376__: replacing a file in a private vault reports "this vault is locked" only when the vault is locked. A vault read that fails for another reason, such as an I/O error, now answers the route's generic "could not be replaced" message instead of the locked refusal, and the server logs the error name and code at debug level. Part of #3276.

## [5.70.51] - 2026-12-31

### Changed

- __#1344__: importing a JSPWiki page converts a Haddock `%%tabbedSection` block with `%%tab-Name` panes into the Tabs plugin (`[{Tabs}]` with a `[{Tab name='Name'}]` per pane), so the panes show as tabs. The other Haddock styles are later slices.

## [5.70.50] - 2026-12-31

### Changed

- __#3521__: the sign-in activity tests build their dates from the current year, so they no longer fail after a year change. No change to how the site runs.

## [5.70.46] - 2026-12-31

### Planned

- __#3488__: added a planning paper, [Formal verification for permissions, vault keys and restore](docs/planning/formal-verification.md), proposing a pilot on page and file permissions with Lean 4 and tests, followed by TLA+ models of vault keys and restore. No change to how the site runs.
- __#3508__: added a planning paper, [A knowledge graph of assets, and an ontology for it](docs/planning/asset-graph.md), describing the relations ngdpbase already stores, mapping them to schema.org, and proposing published JSON-LD and a derived, rebuildable index instead of a graph database. No change to how the site runs.

### Changed

- __#3206__: PageManager closes its test-only provider swap as soon as initialization starts, including when start-up subsequently fails.

- __#3403__: backups stream private stores (pages, history, trash, `store.json` and `user-keys.json`) into an archive beside the backup document, encrypted under the backup key when it is set, so private stores of any size are backed up. A private-store backup failure, or a private-store entry left out of the archive, is reported as an incomplete backup. Start-up removes temporary private-store copies left by an interrupted restore. Restores read this archive and still read older backups that embed `privateFiles`. Slice 5 of #3398.

- __#3155__: giving someone access to act for you (a proxy grant) now refuses the `account-delete` permission with "account-delete is never delegated: only the person deletes their own account", and the give-access form no longer offers it. Deleting an account was already refused for a proxy session and its Delete account card was already hidden there, so a grant carrying it promised nothing; grants already stored are not rewritten.

- __#3257__: the JSPWiki-style form handler (`WikiFormHandler`, for `[{FormOpen}]`, `[{FormInput}]` and `[{FormClose}]`) is retired, along with its `ngdpbase.markup.handlers.form.*` settings and `public/js/wiki-form-validate.js`. It never rendered on a real page, because those names are read as plugin calls first, so a page that still holds the syntax shows `Plugin 'FormOpen' not found` before and after. Use the forms add-on (`[{Form id='...'}]`) to put a form on a page. A site config that still sets the removed keys starts as before.

- __#3150__: after the fresh sign-in prompt, a restored form opens whatever hid it (a collapsed section, tab or panel) and one note at the top of the page says the entries were put back and names the button to press again. The shared `reauthDraft.restore` does this itself, so a page no longer needs its own `onRestore`, `noteIn` or `noteAfter` (those options are gone; only Admin Configuration and Profile passed them, and they no longer do). Nothing is sent until the person presses the button again.

- __#3479__: the left menu shows one "My Private Pages" entry, linking to `/my/vaults`, for a signed-in person who has a vault of their own or may open a shared folder. It is hidden for anonymous visitors, for a person with neither, and while acting for someone else, and it shows in the phone menu too. It is a block in the header below the left menu content, so no site's LeftMenu page needs editing.

- __#3140__: when a person deletes their own account, the notifications only they were sent are deleted, a notification shared with others loses them as a recipient (one for every user stays, minus their dismissal), and their whole vaults folder is removed. Shared folders, the audit log and the pages they wrote stay. An administrator's delete is unchanged. A failure in either step is logged and counted, and never undoes the delete. Slice 4 of #2007.

- __#3165__: a backup no longer carries the pending new database key (`NGDPBASE_DATABASE_KEY_NEXT`) in its copy of the instance `.env`, and a restore keeps this site's own pending key line. Part of #3165.

- __#2363__: an account with no password, signed in by email link, no longer sees "with a password alone" in the red enrol banner or the step-down banner; they say "with your current sign-in" and "as you are now". The banner and `/auth/reauth` now take what an account can add from one shared helper, so both give the same advice.

- __#3276__: with `ngdpbase.files.storage=records`, Delete on a file kept as a record (file picker, profile page, orphan files list) now deletes it through `FileManager` instead of answering 404 and deleting nothing. The default `legacy` setting is unchanged.

- __#2620__, __#2619__: an enabled add-on whose `config/default-config.json` or `domainDefaults` sets any `ngdpbase.auth.` key (or a bare `ngdpbase.auth` entry), as `authentik-bearer.*`, `cloudflare-access.*` or `passkey.*`, is no longer loaded, and the log names the key; before, it could register a bearer sign-in provider of its own with a `default-role` of `admin`. `ngdpbase.auth.factors` in an add-on's `config/default-config.json` is still allowed. An add-on that set such a key stops loading after the upgrade: an add-on keeps the settings of a sign-in method of its own in its own namespace (`ngdpbase.addons.<slug>.*`), and the operator sets a key under `ngdpbase.auth` in their own config file, which is not checked

- __#3401__: a staged whole-site restore onto a fresh install now restores vault and shared-folder attachments before those folders exist, enables SQLite when the backup has databases, and takes the database key from the backup only when this site has none. Add-on files, databases and enabled settings are restored even for add-ons that are not installed yet, and admins are told which add-ons to install and which environment variables on the host override restored settings. Slice 3 of #3398.

- __#3423__: the root lockfile moves to `js-yaml` 4.3.3 and 3.15.3 (the `gray-matter` override) and `ws` 8.23.4, clearing three new high advisories that failed the lockfile audit on every pull request. `pm2` is unchanged.

- __#1704__: the last core views with inline `onclick=` handlers (reader, capture, capture bookmarklet, install reset, maintenance, page diff, edit backup, profile reset, attachments browser, shared-link address boxes) now run through `public/js/header-actions.js` and `data-confirm`, and `viewsScriptNonce.test.ts` holds every core view to no inline handler and no `javascript:` URL. Nothing changes on screen. Step 6 of 6.

- __#1704__: the organizations, users, calendar, convert, diff, attachments and logs admin screens no longer use inline `onclick=`, `oninput=`, `onchange=` or `onsubmit=` handlers, which a strict script-src blocks. Their buttons run through `public/js/admin-actions.js`, with a separate list of names for each screen; the two convert forms stop the browser's own submit in their listeners. Nothing changes on screen. Step 5 of 6.

- __#3399__: pages (including version history, public trash, private vaults, shared folders, and public file records) now participate in BackupManager's staged site restore and swap in at the next start, all or nothing, with strict path containment and sealed-vault checks. Slice 1 of #3398.

- __#1675__: `create:addon --repo` generates type imports from `@jwilleke/ngdpbase-types`, pinned exactly to `ngdpbase.minVersion`, and a standalone `tsconfig.json`, so a new addon in its own repository typechecks without an ngdpbase checkout. The bundled scaffold keeps its relative type imports.

- __#3276__: with `ngdpbase.files.storage=records`, a bracket link such as `[labs.pdf]` on a page in a person's vault finds that vault's file by name, and a vault file beats a public file of the same name on that page. Another reader and every public page see public names only. The default `legacy` setting is unchanged.

- __#1704__: the page editor, the asset picker, a media item, the files and shared-folder pages, the media sort lists, media cards and the shared album page no longer use inline `onclick=`, `onchange=` or `onerror=` handlers, which a strict script-src blocks. Their buttons name an action and one delegated listener runs it; a broken thumbnail still shows its icon, and a sort list only follows a link on the same site. Step 4 of 6.

- __#1704__: the dashboard, audit log and required-pages screens, and the confirm prompts on the configuration reset, shared folders and my-list, no longer use inline `onclick=`, `onchange=` or `onsubmit=` handlers, which a strict script policy blocks. The buttons run through `public/js/admin-actions.js`, with a separate list of names for each screen, and the confirms through `data-confirm`. Nothing changes on screen. Slice 3 of 6.

- __#2494__: a failed sign-in address or delivery choice, attachment delete or journal page shows one plain sentence instead of the error's own text, and the full error goes to the server log. A refusal written for the person, such as "Add an email address first", is still shown. A web address whose host cannot be reached now says so when imported.

- __#1744__: the default search provider is now `MiniSearchProvider` (`minisearchprovider`), with settings under `ngdpbase.search.provider.minisearch.*`. It has run MiniSearch since #1736. The old name `lunrsearchprovider` and the old `ngdpbase.search.provider.lunr.*` keys are still accepted, with a deprecation note in the log, so no site breaks on upgrade. Saved `documents.json` files load unchanged. `lunr` stays a dependency only for its English stemmer and stop words, so search matches what it matched before.

### Fixed

- __#3487__: Browse files outside the editor and the old /attachments/browse address open the Files page. The editor still opens its file picker. Search shows Upload file to people who can upload somewhere.

- __#3505__: the release-update-sites tests create unsigned fixture tags even when the developer git configuration signs tags. No change to how the site runs.

- __#3203__: a shared folder page still opens when the places available for uploads cannot be read; only its Upload file button is hidden. Adds tests for preselecting shared folders whose names are percent-encoded in the URL.

- __#3404__: restoring a backup with page history and trash onto a host that uses the default page provider, such as a fresh install, now keeps that history and trash. Database backups and restores also load the database driver correctly when ngdpbase runs from source. Adds an end-to-end fresh-host restore test and updates the backup and restore guides.

- __#3379__: with `ngdpbase.files.storage=records`, a link by name on a vault page opens the first file listed when one vault holds two files of the same name, as the public place does. A vault file still overrides a public file of the same name.

- __#3481__: the Private Stores admin page (`/admin/stores`) keeps the signed-in admin in the header instead of showing Login and Register. The Encrypt button still appears only on that admin's own vaults.

### Added

- __#3483__: the admin dashboard shows Private stores and Shared folders cards, the two pages link to each other, and both tell admins to create and confirm the shared folders' recovery words before creating a shared folder.

- __#3507__: tests run the JSPWiki conversion corpus through the real file importer for both JSPWiki and Markdown files, checking the saved page body. No change to how the site runs. Slice 3 of #1340.

- __#3482__: /my/vaults links each vault's name to the vault and puts a + Add button on every vault card; the journal card opens today's journal entry, and a locked vault asks the person to unlock it first. A Shared folders section lists the folders the person may open. The /my list pages and notifications no longer show a Back to Profile button.

- __#3032__: requests are escalated automatically by the `core.request-sla-escalation` maintenance job, every five minutes, using the add-on's SLA rules. Each step fires once and keeps the request's status; targets and CC addresses get an alert, and the requester gets a generic note. An add-on may file a request with its own `sla` settings (migration `20261231160000`).

- __#1711__: the site-wide default currency is `ngdpbase.default.currency`, an ISO 4217 code shipped as `USD`. Add-ons read this one setting. Startup logs an error when the value is not three uppercase letters.

- __#3451__: an outsider without an account follows one request through a private link emailed when an add-on files it with `outsiderEmail`, including anonymous submissions to forms that need review. The link shows only that request and allows replies and withdrawals; handlers and the outsider can have it resent. Only its hash is stored (migration `20261231010000`), and it stops working when the request is closed, rejected or withdrawn.

- __#3402__: `node dist/src/restore.js <backup>` restores a downloaded backup onto a fresh host, on bare metal, in Docker or in Kubernetes, before the first start or while the site is stopped. It verifies the backup and its key, stages the restore into this host's `FAST_STORAGE` and `SLOW_STORAGE`, and prints what the operator still has to do. Slice 4 of #3398.

- __#3029__: requests can be routed, assigned and forwarded (RequestManager slice 3 of #2227). Each request type's handler is set in its add-on's `ngdpbase.addons.<slug>.routing`: a permission, an email group named there, or code the add-on registers with `host.registerRouteHandler`. `assign` moves a request to `assigned` and `forward` hands it to another handler; both are asked of the PDP by the request's permission and write one history row with from, to and time. `listQueue` follows the current handler, so a forwarded request leaves the previous handler's queue. Notices stay generic. Requests with no routing behave as before. New audit events `review-assigned` and `review-forwarded`; migration `20261230120000`.

- __#1494__: App Health (`[{AppHealthPlugin}]`) gains an admin-only (`admin-system`) report-only __Page file compliance__ check reusing shared rules in `src/utils/pageCompliance.ts` (and bringing `scripts/check-metadata-compliance.ts` into `tsconfig.json`). Admins can select rows or __Select all__, preview per-page fixes in a native `<dialog>`, and bulk __Convert to NCM__ via `POST /admin/convert/bulk/preview` and `POST /admin/convert/bulk/execute` with image localization off and one audited version per page; private pages are listed and converted only in their owner's session. Non-admins see neither the check nor the action.

- __#1628__: the admin dashboard shows "N accounts still use an old password format" while any account's password is still a legacy hash from before #1042, and lists those accounts, each linking to its edit page. Nothing is reset: an account leaves the list when it next signs in and its hash is upgraded. The notice is left out when none remain, and no password hash is shown.

- __#3343__: a signed-in owner whose encrypted store is locked sees a "Vault locked" button in the header bar, beside the notifications bell. It opens the password unlock and returns to the page they were on after a correct password. The unlock page opens by saying the vault is locked and asking for the password; the recovery words stay as the second option.

- __#1925__: make a new set of recovery words while signed in, from `/my/vaults` or the recovery words banner: the owner's password, a fresh sign-in on both steps, the 12 words typed back with the #1928 tick; only the recovery wrap is replaced, on the key file as it is then, and recorded first as `vault-recovery-words-replace`.

- __#1639__: Admin → Permissions lists every permission with its source, audit and step-up settings and the roles and policies that grant it; an administrator with config-manage changes those settings there, recorded as config-change, and a change the boot check would refuse is refused with the reason.

- __#1640__: a policy can carry `"enabled": false` to switch it off without deleting it. It is skipped by the evaluator, the role summary and the policy displays, and the configuration save refuses a non-boolean value. The Admin → Policies screen that sets it is a later change.

- __#1854 (#3240)__: a file of the exact name beats a page that matches it only loosely; `[Missing.pdf]` and the Image and ATTACH plugins show one "File not found" marker instead of a Create page link or their own wording; `GET /files/public/:name` and `GET /files/vault/:owner/:vault/:name` serve a file by place and name, with the same headers as `/attachments/:id`.

- Future enhancements

## [5.70.9] - 2026-12-31

### Added

- __#3450 (#3456)__: `[{MyRequests}]` and `[{MyQueue}]` list, on any page, the requests the viewer filed and the requests waiting on them, with status, priority, SLA and kind filters (RequestManager slice 4 of #2227). The core page `/requests/:id` shows a request and takes replies and withdrawals. New audit events `review-replied` and `review-withdrawn`; migration `20261231000000`.
- __#3033 (#3448)__: every email a request sends to an email group records whether it was sent or failed as a `SendAction` row in the request's history (RequestManager slice 7 of #2227). Reviewers can use __Resend email__ on `/reviews` and the Executive Hub to send the generic notice again to the current email group; that result is recorded too.
- __#3031 (#3438)__: the add-on that filed a request can register a status-change callback with `host.registerReviewHandler(handlerId, fn, onStatusChange)` (RequestManager slice 5 of #2227). It hears every saved status change, rejection and withdrawal included, with ids and statuses only. A failed callback leaves the change in place, writes a history row and is retried up to three times by a BackgroundJobManager job.
- __#3116 (#3445)__: the subjects core builds (user, channel, parse and job contexts) are marked as core-minted, so the policy information point can tell them from a subject an add-on built.

### Changed

- __#3400 (#3412)__: a whole-site restore now stages user accounts, the custom settings file, and the user-keywords vocabulary, and puts them in place at the next start with the rest of the restore. Sessions are not restored. At that start the search index is rebuilt from the restored pages, and the page index is rebuilt from those pages. Slice 2 of #3398.
- __#3167 (#3452)__: ingest and the MCP create and update tools accept `format: 'jspwiki'` to convert JSPWiki lists, `~` escapes and numbered footnotes. Convert to NCM does the same for an older page imported from JSPWiki, or when the editor ticks `Convert as JSPWiki` in the preview. The converted page records `jspwikiConverted: true` so a later conversion keeps its Markdown. Without a declared source, nothing changes.
- __#3364 (#3416)__: `[name]` and `[text|name]` links count as file links in the orphan-files and referring-pages views.

### Fixed

- __#3397 (#3414)__: the private-store unlock saves the session before it redirects, so the "Vault locked" indicator shows on the page it returns to for a passkey session with no vault copy.
- __#2708 (#3436)__: a magic link to an address with no account shows its confirmation page first, leaves no failed-sign-in record, and the POST still creates the account and signs in.
- __#3153 (#3435)__: a new account with a reused username lists no audit rows or sign-in activity from the old account.
- __#3282 (#3444)__: the forms and elasticsearch admin routes show plain sentences in place of the error's own text.

### Documentation

- __#3434__: the own-records permissions are split by who holds the records.

## [5.70.4] - 2026-12-30

### Added

- __#3029 (#3422)__: requests can be routed, assigned and forwarded (RequestManager slice 3 of #2227). Each request type's handler is set in its add-on's `ngdpbase.addons.<slug>.routing`: a permission, an email group named there, or code the add-on registers with `host.registerRouteHandler`. `assign` moves a request to `assigned` and `forward` hands it to another handler; both are asked of the PDP by the request's permission and write one history row with from, to and time. `listQueue` follows the current handler, so a forwarded request leaves the previous handler's queue. Requests with no routing behave as before. New audit events `review-assigned` and `review-forwarded`; database migration `20261230120000` runs at the first start on this release.
- __#3399 (#3405)__: pages (including version history, public trash, private vaults, shared folders and public file records) take part in BackupManager's staged site restore and swap in at the next start, all or nothing, with strict path containment and sealed-vault checks. Slice 1 of #3398.

### Changed

- __#1704 (#3417)__: the organizations, users, calendar, convert, diff, attachments and logs admin screens no longer use inline `onclick=`, `oninput=`, `onchange=` or `onsubmit=` handlers, which a strict script-src blocks. Their buttons run through `public/js/admin-actions.js`, with a separate list of names for each screen. Nothing changes on screen.

### Fixed

- __#3428 (#3432)__: on a shared checkout (`core.sharedRepository=group`), `./server.sh update` and the merge and add-on pull in `scripts/release-update-sites.sh` now run with umask 007, so new folders are 770 and new files such as `addons/*/package*.json` are 660 and the next operator can still write them. `./server.sh update` puts the caller's umask back while it stops and starts the site, and other checkouts keep the caller's umask. Existing files are not changed.
- __#3423 (#3424)__: the root lockfile moves to `js-yaml` 4.3.3 and 3.15.3 (the `gray-matter` override) and `ws` 8.23.4, clearing three new high advisories that failed the lockfile audit on every pull request. `pm2` is unchanged.
- __#3139 (#3413)__: `/profile/access` with a page number past the last page says "No more entries on this page." with a "Back to the first page" link that keeps the current view, in place of "Nothing recorded yet."

## [5.70.0] - 2026-12-30

### Added

- __#1825 (#3393)__: an add-on can declare plain words for its own event types under `ngdpbase.addons.<slug>.access-words` in its `config/default-config.json`, and a person's access view (`/profile/access`) shows them in place of the "phr record read on phr-record 8f3a…" fallback while the add-on is running. A name must start with the add-on's slug and a dash, core's own words win for core event types, and an add-on that declares nothing changes nothing.
- __#1628 (#3395)__: the admin dashboard shows "N accounts still use an old password format" while any account still has a password hash from before #1042, and lists those accounts, each linking to its edit page. Nothing is reset; an account leaves the list when it next signs in. The notice is left out when none remain, and no hash is shown.
- __#1494 (#3396)__: App Health (`[{AppHealthPlugin}]`) gains an admin-only, report-only __Page file compliance__ check. An admin can select rows or __Select all__, preview the fixes per page, and bulk __Convert to NCM__ with one audited version per page. Private pages are listed and converted only in their owner's session. Non-admins see neither the check nor the action.

### Fixed

- __#1675 (#3394)__: `create:addon --repo` generates type imports from `@jwilleke/ngdpbase-types`, pinned exactly to `ngdpbase.minVersion`, and a standalone `tsconfig.json`, so a new add-on in its own repository typechecks without an ngdpbase checkout. The bundled scaffold keeps its relative type imports.

### Documentation

- __#3392 (#3391)__: `AGENTS.md` points to the no-root Playwright guide, so agents on a host without root stop asking for a root install.

## [5.69.0] - 2026-12-30

### Added

- __#3276 (#3366, #3369, #3375, #3377)__: with `ngdpbase.files.storage=records`, the rename route renames a file record through `FileManager.rename`; the route that sends bytes serves a record through `FileManager`, with the page walk deciding, and `/view/files/{uuid}` opens a public file from a search hit (#3308); `POST /files/replace` puts new bytes in the file a place holds under that name as a new version of the same id; and a bracket link such as `[labs.pdf]` on a page in a person's vault finds that vault's file by name. The default `legacy` setting is unchanged.

### Changed

- __#1704 (#3370, #3378)__: the dashboard, audit log and required-pages screens, the page editor, asset picker, media views, files and shared-folder pages, and the shared album page no longer use inline `onclick=`, `onchange=`, `onsubmit=` or `onerror=` handlers, which a strict script policy blocks. Their buttons name an action and one delegated listener runs it, and the confirm prompts use `data-confirm`. Steps 3 and 4 of 6; nothing changes on screen.

### Fixed

- __#3382 (#3383)__: scheduled feed fetches were refused since v5.65.0, so feeds never refreshed and a site showed "Stale data feed". The feeds scheduler now hands the import the job context core gave it, with the per-fetch reason added by a new host function that keeps core's mark. A context an add-on builds by hand is still refused.
- __#3371 (#3372)__: the lockfile's `minimatch` is raised to 11.0.31, past GHSA-p9q2-3w37-w9wr, so the `Lockfile audit` check passes again.
- __#3302 (#3362)__: the `headerActions` test strips script blocks with a JSDOM parse instead of a regexp, closing code scanning alerts 401 to 404. Test only.
- __#3363__: `tar` raised from 8.2.1 to 8.2.2.

## [5.68.0] - 2026-12-30

### Added

- __#3343 (#3347)__: a signed-in owner whose encrypted store is locked sees a "Vault locked" button in the header, which opens the password unlock and returns to the page they were on.
- __#3318 (#3352)__: every page and file delete button asks who links to the page or file first, and a native dialog lists them when any do.
- __#3319 (#3359)__: App Health lists orphan files beside orphan pages, with a Delete button on the files the viewer may delete.
- __#3276 (#3349, #3350)__: with `ngdpbase.files.storage=records`, `FileManager` gets history, rename, replace by name and delete of a file record.
- __#2256 (#3331)__: `PolicyInformationPoint.rolesFor(subject)`; nothing calls it yet, so no decision changes.

### Changed

- __#3317 (#3351)__: `asset-delete` is taken off `editor-permissions`, so a file's own category decides who may delete it, as for a page.

## [5.67.0] - 2026-12-29

### Added

- __#1925 (#3159)__: make new recovery words while signed in.
- __#3273 (#3286)__: a file is stored as a record plus its bytes on the page path, behind `ngdpbase.files.storage` (default `legacy`).
- __#3274 (#3303, #3316)__: a file gets the same permission walk as a page; `asset-edit` and `asset-delete` are paired with the category page write policies.
- __#3275 (#3304)__: file records are in the page search index.
- __#3276 (#3321)__: put, list, get and find files by name as records.
- __#3246 (#3269)__: a second file of one name is refused at put.
- __#1854 (#3240)__: files are linked and served by name.
- __#2558 (#3253)__: rename a local attachment and rewrite its pages.
- __#1464 (#3288)__: `PageManager.adoptUuid` re-identifies a page and its history.
- __#3169 (#3237)__: re-run the setup decisions from admin configuration.
- __#3291 (#3298)__: `./server.sh update` refuses, before it changes anything, when the account cannot write a path the update rewrites.
- __#2650 (#3279)__: `release-update-sites.sh`, with a JSON add-on check and a `--skip-backup` flag.
- __#3340 (#3342)__: every passkey enrolment writes one log line and tells the person which of six outcomes it ended in; the Profile page shows the 8-character credential id prefix beside each passkey. An account with no vault is told only "Passkey added."

### Fixed

- __#3333 (#3337)__: `user-read` is required for session users, and the list is cached.
- __#3334 (#3338)__: thumbnails follow the same private-file read check as the attachment itself; private thumbnails are no longer sent with public caching.
- __#3261 (#3264)__: the SVG cleaner, lockfile and lint failures of the 26-package update.

### Changed

- __#2165 (#3238)__: `POST /attachments/upload` is removed.
- __#1704 (#3299)__: header menu actions run from a delegated listener, not inline handlers.
- __#2494 (#3245), #3241__: the last error sites, unmatched requests and uncaught errors answer in plain sentences.
- __#1733, #3243, #3250 (#3239, #3244, #3252, #3256, #3270, #3281)__: the Footnotes, Comments, form validation, calendar, DataFeed map and page tabs scripts are static files, not inline scripts.
- __#3260, #3259__: `nodemailer` 11.1.0 (major) and `diff` 10.0.1.
- __#3268 (#3271), #3190 (#3265), #3251, #3263__: e2e passkey carried to the later setups, enforced CSP violations only, and two flaky tests made stable.
- __#3017 (#3280), #3277 (#3278), #3284 (#3285)__: developer guide and `files.md` updates.

## [5.66.0] - 2026-12-27

### Added

- __#1853 (#3193)__: a version list for each file (first step).
- __#2164 (#3202)__: an Upload file button on shared folder pages.
- __#1639 (#3207)__: a permissions screen for the audit and step-up settings.
- __#1825 (#3218)__: audit rows name the vault owner (slice 2).
- __#3222__: an access policy can be disabled with `"enabled": false`.
- __#3225__: an add-on job's schedule and enabled setting are read under `ngdpbase.addons`.
- __#1854 (#3216, #3234)__: a bracket link can link a file by name, in the page render too.
- __#3227__: a recent sign-in activity page on the profile.
- __#3169 (#3233)__: the install form shows the setup decisions.
- __#3117 (#3235)__: the system info page shows the release, commit and build date.

### Fixed

- __#3126 (#3192)__: the page provider is an ES private field.
- __#3198__: the page provider is sealed after `initialize()`.
- __#3213__: a version is recorded for vault file description and filename edits.
- __#3204 (#3209)__: the e2e setup's passkey is kept for the whole run.

### Changed

- __#3220__: the menus, admin page and editor say Files.
- __#1744 (#3221)__: `LunrSearchProvider` is renamed `MiniSearchProvider`; the old name and `ngdpbase.search.provider.lunr.*` keys are still accepted.
- __#1850 (#3226)__: the guides are the single source of truth; the posture docs are retired.
- __#3208, #3195, #3201__: e2e host setup docs and two tests.

## [5.65.0] - 2026-12-27

### Added

- __#1698 (#3171)__: admin recovery actions for a locked-out person, with no typed password.
- __#1705 (#3170)__: a report-only script policy and a `/csp-report` endpoint (first step).
- __#2074 (#3166)__: the Data plugin (first step).
- __#2078 (#3157)__: change the database key by staged restore.
- __#3158__: flag a second-factor approval from an unknown device.
- __#3160__: a job vault pass (first step).
- __#2002 (#3146)__: version ranges on add-on dependencies.
- __#3138__: who read or changed my data, at `/profile/access`.
- __#1627 (#3137)__: one table of setup security decisions (first step).
- __#2276 (#3136)__: record write refusals at the permission door.
- __#2007 (#3142)__: a person can delete their own account (first step).
- __#3110 (#3115)__: a shared media card with edit and Block on every media list.
- __#3102 (#3108)__: suggest keywords from media items and pages in the media edit dialog.
- __#3132, #3127__: the `/search` query bar, and file hits for every signed-in reader.
- __#1857 (#3121)__: one search over every file type from All sources.
- __#3100__: an admin can encrypt the unencrypted files in a shared folder.
- __#3112__: the encryption status badge on page view and Page Information.
- __#3094__: seal a plaintext vault in place from its door.
- __#3168__: the JSPWiki import converts `#` lists, `~` escapes and `[1]` footnotes.
- __#3059__: the notification pages are unified.

### Fixed

- __#3152 (#3183)__: the favicon warning counts the theme's own icon.
- __#3118 (#3123)__: a store whose `store.json` cannot be read is closed.
- __#3186__: the audit log records the page owner on a refused read.
- __#3176__: the plain-http sign-in warning clears when https returns.
- __#2738 (#3119)__: a request or job context forged by an add-on is refused.
- __#3141 (#3143)__: a vault page's writes ignore frontmatter audience.
- __#3109 (#3111)__: poster frames for DV `.mov` videos.
- __#3063 (#3074)__: H.264 `.mov` plays in the browser, and DV `.mov` shows a poster with a download.
- __#3134__: a diff of a missing version is a 404, and the error page renders.
- __#2739 (#3128)__: the page provider is handed to core only.
- __#2721 (#3125)__: the backfill retries skipped accounts and reads the whole audit log.
- __#2244__: the unused vault files list matches older mention names.
- __#3101__: table rows are no longer broken by an escaped `[[{` in a cell.
- __#3093__: the journal vault follows the site's encryption setting.
- __#3002 (#3003)__: the agent token form uses the configured max TTL hours.
- __#3096__: PM2 daemon handling is scoped to the active `PM2_HOME`.
- __#3122__: the dashboard shows Active `<n>`, and notice retention is documented.

### Changed

- __#3083 (#3092)__: CI updates one behind PR branch on push to master.
- __#3113__: kit sync to v2.0.0.
- __#3106, #3095__: a search planning page, and plain-English vault and shared-folder definitions.

## [5.64.0] - 2026-12-25

### Added

- __#3076 (#3082)__: one Create Page dialog with a Where does it go list, covering the public option, the reader's vault, and each shared folder the reader may file in.
- __#3075 (#3081)__: Encrypted status for each shared folder, and a menu link to `/shared`.
- __#3078 (#3080)__: the media scanner flags a space in a file extension at scan time.
- __#3066 (#3068)__: a site can turn shared folders off, and an admin can remove an empty shared folder.
- __#1969 (#3047)__: a person can choose how documents are delivered, on `/profile`, and an administrator can choose it for another person.

### Fixed

- __#3084 (#3085)__: the Alpine Docker image includes `perl`, so `exiftool-vendored` media indexing works in Docker and Kubernetes, and CI smoke-tests those runtime tools.
- __#3077 (#3079)__: the media index stores the video codec trimmed, with a script for existing entries.
- __#3063 (#3069)__: media search results link to the item page, with a Back button.
- __#3035 (#3040)__: credentials with no sign-in level fail closed, and bearer credentials are held to `TOKEN_ROUTE_MAP`.

### Changed

- __#3065 (#3067, #3073)__: the encrypted-folders developer guide, plus four wording fixes from review.

## [5.63.0] - 2026-12-24

### Added

- __#1557 (#3051)__: a __Notifications__ page at `/my/notifications` where a person sees and dismisses their own notices, a bell with the open count and a one-line banner in the header of every signed-in page.
- __#1878 (#3049)__: the admin dashboard warns when the site name, favicon or base URL is still the shipped default, and both restore cards warn while the name is the default.
- __#1700 (#3050)__: a passkey sign-in with no vault copy logs one line, `no vault copy for <username>`.
- __#1605 (#3048)__: an app that asks `/oidc` for a fresh sign-in (`prompt=login` or an expired `max_age`) is sent to step-up and continues its sign-in afterwards.
- __#2799 (#3036)__: request statuses with one transition table, an append-only schema.org `Action` history, FHIR `RequestPriority` and the approved lifecycle.
- __#1969 (#3045, #3046)__: a per-person delivery choice, email or postal mail, and `ChannelManager` methods that ask the configured role to post a letter and tell it who cannot be reached. Nothing calls them yet.
- __#2089 (#3007)__: the shared `views/_page-heading.ejs` partial for core and add-on views; 13 core admin views use it.

### Changed

- __#3039__: the bootstrap developer guide matches the code and the #3038 storage rules.

## [5.62.0] - 2026-12-24

### Added

- __#3006, #2995 (#2998), #3016__: `/robots.txt`, `/rss.xml` and `/llms.txt` are served, gated on `ngdpbase.seo.enabled`; the SEO and discoverability guide is in the docs (#3015).
- __#2996 (#2999)__: per-site read visibility for user-profile pages.
- __#3001 (#3022, #3028)__: the `[{Widget}]` card frame with an error boundary, and the Stat, List and DataTable plugins with no-code data sources. The plugin developer guide is in the docs (#3027).
- __#2786 (#2983)__: body plugins, `[{X}]body[{/X}]`.
- __#1311 (#2981)__: the media scanner indexes audio files.
- __#1997 (#2989)__: a successful backup marks earlier backup-failure notices resolved.
- __#3037__: the media path keys are declared under `FAST_STORAGE`.
- __#3011__: calendar `reserve`, `setChecklist` and `confirm` helpers.
- __#1190 (#3014)__: a config key read but declared nowhere logs one warning; InterWiki sites are read only through `ConfigurationManager`.
- __#2817__: the importer writes GitHub alerts for status boxes.

### Fixed

- __#2993 (#2997)__: no session or `connect.sid` cookie is set for a cookie-less GET, HEAD or OPTIONS.
- __#1702 (#3042)__: removing a passkey removes its copy of the vault key.
- __#3010, #3005__: one update per site runs at a time, and the update's git calls run with hooks off.
- __#3009__: the parse cache is keyed on token, proxy and share delegation.
- __#2285 (#2988)__: `/sitemap.xml` is built without `provider.pageIndex`.
- __#2271 (#2987)__: `createUserPage` matches `urn:` and case-insensitive authors.
- __#2986__: InterWiki prefixes match case-insensitively.
- __#3020, #3023__: unreadable front matter throws on every parse, and the remaining `matter(x)` calls pass `{}`.
- __#2824 (#3000)__: `domutils` and `linkedom`'s `htmlparser2` are overridden to clear the audit.
- __#1190 (#3008, #3019, #3021, #3024, #3025)__: 41 config keys nothing reads are removed, two unused getters are deleted, and the unread list is enforced.

### Changed

- __#3038 (breaking)__: a data folder is required at every start. With `FAST_STORAGE` and `INSTANCE_DATA_FOLDER` both unset or empty, the server and its scripts exit with status 1 and a message naming the variable; there is no `./data` fallback and no git-checkout test. `INSTANCE_DATA_FOLDER` alone is still accepted as `FAST_STORAGE`, with one deprecation warning at start; set with `FAST_STORAGE` it defaults to it. An empty value counts as unset. An unset `SLOW_STORAGE` becomes `FAST_STORAGE` with one warning at start. The Docker image sets `FAST_STORAGE=/app/data` and no longer sets `INSTANCE_DATA_FOLDER`; the compose files and Kubernetes ConfigMap example set `FAST_STORAGE`.
  - __Upgrading__: set `FAST_STORAGE` (rename `INSTANCE_DATA_FOLDER`, same value, to silence the warning) in the environment, `.env`, compose file or ConfigMap, then set `SLOW_STORAGE` if bulk data is on another disk. Docker installs that mount data at `/app/data` need no change. The steps are in [docker/DOCKER.md](docker/DOCKER.md#upgrading-to-the-release-that-requires-fast_storage-3038).

## [5.61.0] - 2026-12-22

### Added

- __#2953 (#2954)__: NAS search is controlled by one list, `ngdpbase.addons.elasticsearch.nas-mounts`; an active entry names the accounts and roles that may search its folder, and an account named in no entry gets 403.
- __#2949 (#2951)__: `[{ConfigAccessor type='interwiki'}]` lists the InterWiki sites, and SystemInfo's Intersite References uses it.
- __#2955 (#2956)__: the admin search page shows when the search index was last built.
- __#2958 (#1700 slice 4)__: the passkey list says which passkeys unlock the private vault.

### Fixed

- __#2946 (#2948)__: SystemInfo lists the `ngdpbase.interwiki.*` keys.

### Changed

- The agent kit synced to v2.0.0 (#2961, #2963), and the project sync maps `need-manager` to the Needs Answer column (#2957).

## [5.60.0] - 2026-12-21

### Added

- __#1700 slice 3 (#2924)__: signing in with a passkey unlocks the private vault, using the passkey's PRF output.
- __#2941 (#2942)__: `GET /auth/oauth/:name/start` starts OIDC sign-in from an identity provider's app tile; the launch URL pattern is in the docs.
- __#2917 (#2935)__: `fix-page-markdown --apply --as-group-member` lets a member of the site's group run it offline, and `migrate-journal-pages` keeps a page's mode.
- __#1340 (#2928)__: the JSPWiki syntax corpus, its inventories and the render harness are committed as fixtures.

### Fixed

- __#2929 (#2930)__: every account can read public pages, attachments and search them, after a password sign-in steps `admin` down.
- __#2932__: a journal page with no `journal-date` and no date in its title is listed in `/my/journal` under its created date (#2908).
- __#2931__: a journal entry whose `journal-date` is not in quotes is listed in `/my/journal` (#2889).
- __#2933 (#2934)__: the vault index carries each page's `system-category`, `/my/journal` lists the private side from it, and an indexed page that cannot be read is logged.
- __#2918 (#2919)__: Upload stays off until a file or folder is chosen.
- __#2920 (#2921)__: the Image plugin says `Image not found` for a bare name that matches no uploaded file.

### Changed

- The agent kit synced to v2.0.0 (#2922, #2943).
- __#2927 (#2939)__: Dependabot ignores ts-ics 2.4.10.

## [5.59.0] - 2026-12-20

### Added

- __#1700 slice 2 (#2906)__: passkey enrolment stores a PRF vault copy, and the page says when none was kept.
- __#2911 (#2913, #2914)__: `migrate-journal-pages` migrates imported journal pages (category, journal-date, audience) with a dry run, `--apply` after a backup, and `--recheck`; `--audience` is required.
- __#1347 slice 2 (#2905)__: `fix-page-markdown` re-reads each page after `--apply` and says so when a step still changes it.

### Fixed

- __#2909__: an undated journal page takes its date from its title, so `/my/journal` lists the imported pages (#2908).
- __#2912__: sist2 is out of asset search and stays in NAS search (#1449).

### Changed

- The agent kit synced to v2.0.0 (#2910).

## [5.58.0] - 2026-12-19

### Added

- __#1700 slice 1 (#2891)__: a vault key can be wrapped under a passkey's PRF output.
- __#1502 slice 1 (#2899)__: Elasticsearch NAS search is gated by a permission per share.
- __#1333 slice 1 (#2898)__: a page save times each of its phases.
- __#1190 slices 1 to 3 (#2895, #2896, #2897)__: the shipped config declares the filter, versioning, search, markup and Authentik bearer keys, with a reason for each key kept.
- __#2884__: a test fails when code reads a config key no shipped config declares.
- __#2890__: a JSPWiki corpus test runs through the NCM entry points.

### Fixed

- __#2892__: the confirm-before-submit handler in views is a delegated listener.
- __#2900__: `fix-page-markdown` runs from its compiled file (#1347 slice 1).
- __#2885__: the asset sources are asked at the same time.
- __#2886__: the server refuses to boot when instance data sits inside a checkout.
- __#2889__: writes to a vault's page index take turns, so one save no longer drops another's entry.

### Changed

- The agent kit synced to v1.15.0 (#2879) and v2.0.0 (#2893).
- __#2883__: the takeout import docs describe the ICE engine.

## [5.57.0] - 2026-12-18

### Added

- __#2864__: a JSPWiki `;term:definition` line now converts to a bullet (`- __term:__ definition`) on ingest, MCP and Convert to NCM, through a new `jspwiki-definitions` fix step the JSPWiki converter calls. The importer used to write `**term**: def`.
- __#2849__: an admin-only `POST /api/admin/pages/copy` copies a page to another instance through PageManager, keeping its uuid and slug, and refuses the copy, listing the users, when an author or editor is missing on the target.

### Changed

- __#2866__: `ConfigReader` is declared once in `src/types/ConfigReader.ts` and imported by the egress policy, security posture and TLS config; no behaviour change.
- The agent kit synced to v1.15.0 (#2869), the project-sync workflow labels issues onto project 5 Priority and Status (#2867) and takes a `project_number` input (#2880), and the PR template has a How to verify section (#2878).

## [5.56.0] - 2026-12-18

### Added

- __#2838__: an add-on that owns a vault store can implement `vaultFileReferences(ctx, { owner, store, attachmentIds })` to say which of its files it still holds. A held file is no longer listed under "Unused files in your vaults", and `DELETE /attachments/:id` refuses it with `409` naming the add-on. A store with no add-on owner, or an owner with no hook, behaves as before; an owner that is not loaded or whose hook fails holds every file. Typed in `@jwilleke/ngdpbase-types`.

- __#1855 (#2828)__: the Upload file dialog takes several files, a folder pick (`webkitdirectory`) or a zip. Each file keeps its relative path as a name under the chosen place, never as a location, and goes through ICE and `FileManager.put`, sealed in a sealed vault. One plain file still posts to `POST /files/upload`.
- __#2840 (#2843)__: an ICE scheduled folder scan judges each path against its own last-scan digest, so a file reverted to an earlier content is no longer skipped as unchanged.
- __#2841 (#2844)__: an add-on can declare an endpoint as an OAuth 2.1 protected resource with `host.declareProtectedResource`. Core answers a missing or wrong token with 401 and RFC 9728 metadata, binds the token to that endpoint's audience, and gives the route the verified `client_id`. No add-on declares one yet, so nothing changes until one does.

### Fixed

- __#2831__: pm2's `semver` is overridden to 7.8.6.

### Changed

- The agent kit synced to v1.15.0 (#2825, #2833, #2834).

### Planned

- Future enhancements

## [5.55.3] - 2026-12-17

### Planned

- Future enhancements

### Added

- __#2780 (#2804)__: any signed-in user (not only an admin) who signed in over a trusted network (the VPN) with a password and an email link can add a passkey without already holding one, so a new phone no longer loops on the passkey prompt. Set `ngdpbase.auth.passkey-enrolment.trusted-networks` to a list of CIDR ranges (empty by default, so nothing changes). Only adding a passkey, for any role; every other network and account-security change steps up as before. A request carrying a forwarded address is never trusted while `ngdpbase.server.trust-proxy` is off or `true` (set a hop count or proxy subnets). Each use is audited as `reauth-network`.
- __#2814 (#2819)__: `AttachmentManager.getStoreFileText` returns the text of a PDF an add-on kept through ICE `keepOriginal` as `{ text, needsOcr }`, to the file's owner under the file's own read rules, so the add-on no longer gets nothing back.
- __#2816 (#2821)__: a required page "Using Alert Boxes" shows the five GitHub alert types and which to use, linked from "Page Content" and "Markdown as we use it".

### Fixed

- __#2813 (#2818)__: a `%%warning` box is readable in Dark Mode: the default, fairways and volcano themes define `--alert-warning-bg`, `--alert-warning-border` and `--alert-warning-text`, with text at 4.5:1 or better.
- __#2808 (#2809)__: a site that starts while its backup folder is refused (EACCES on a mount) names the real error, keeps `backup.health` registered and registers `backup.auto` on the next run once the folder is readable, with no restart.

### Changed

- The agent kit synced to v1.15.0 (#2810, #2812).

## [5.55.2] - 2026-12-14

### Planned

- Future enhancements

### Added

- __#2150 (#2796)__: `/files` names a user's own locked sealed vaults, marked locked, with an unlock link; it never lists or reads what is inside, and no one but the owner is told the vault exists.

### Changed

- __#2798 (#2800)__: `ReviewManager` is now `RequestManager` (`src/managers/RequestManager.ts`, `src/types/Request.ts`, [RequestManager.md](docs/managers/RequestManager.md)), the first slice of the request queue epic. `getManager('ReviewManager')` still returns the same instance and logs a deprecation warning once; the old name is removed after one release. The `review_requests` table, `/reviews`, the `association-review` permission, `host.registerReviewHandler` and the audit event names are unchanged, so no data migration.
- __#2794, #2789 to #2793__: Dependabot dependency bumps (root minor and patch group, `@types/node`).
- __#2797__: the agent kit synced to v1.15.0.

## [5.55.1] - 2026-12-13

### Planned

- Future enhancements

### Fixed

- __#2779 (#2781)__: a refused passkey sign-in shows the host and the browser's error with another way in, and records it: the page posts the error to the new rate-limited `POST /auth/passkey/client-error`, which writes a `passkey-client-error` audit record, and the passkey options routes log `Host`, `Origin` and the rpID they send.

### Changed

- __#2784__: the agent kit synced to v1.15.0.

## [5.55.0] - 2026-12-13

### Planned

- Future enhancements

### Added

- __#2150 (#2763, #2764)__: `GET /files` lists the places a user can open and what is in one: a place picker, pages and files in one list, filters by type and name, and the existing Upload file dialog. `FileManager.placesReadableBy` and `FileManager.contents` answer from the user's own read rules.
- __#2767 (#2769)__: an uploaded PDF's embedded text is read in ICE's vetting stage, in a process of its own with hard limits, and kept on the file's record, so asset search finds words that appear only inside a PDF under the file's own read rules.
- __#2737 (#2758)__: `host.registerJob` and `host.registerMaintenance` for add-ons. Each scheduled or boot run is stamped with the add-on's own name instead of running as core's unstamped system job.

### Fixed

- __#2759 (#2762)__: with `ngdpbase.security.shared-group` on, database backups and staged restore files get the same mode as every other secret file instead of 600, so a group member can read and prune them.
- __#2009 (#2766)__: NCM conversion notices say what happened, why it matters, what to do and which `/view/` page, and the whole-body warning appears only when the page had nav, header, footer or aside.

### Changed

- __#2760__: the agent kit synced to v1.15.0.

## [5.54.0] - 2026-12-10

### Planned

- Future enhancements

### Added

- __#2747 (#2749)__: a `ngdpbase.security.shared-group` setting, off by default. On, secret files are written `0660` in `2770` folders and start-up stops cutting group access, so operators who share the server's service-account group can read, list and clean its private files. Off keeps every mode as before. With it on, group members can replace sign-in data, so the risk is written in the setting's comment and in `docs/security-posture.md`.

### Fixed

- __#2721 (#2735)__: a start-up backfill records the `second-factor-enrol` consent for email second factors enrolled in v5.52.0 or v5.52.1, so those accounts need their second step again instead of signing in with a password alone.
- __#2259 (#2740)__: an add-on's host context can no longer write pages as the system job or as another user. Every context the host mints for an add-on carries the add-on's slug, and the page door refuses such a context everything but the add-on's own pages.
- __#2746 (#2748)__: an install reset writes its copies of user files to the backup folder, one per file, and start-up removes the five named leftover `users.json` copies that sat beside the live file.
- __#2751 (#2752)__: an existing `data/channels` folder follows the shared-group setting at start, so the group can read it after a restart without waiting for the next save.

### Security

- __#2742__: `css-what` 8.0.0 to 8.1.0 (`parse()` no longer overflows the stack on deeply nested selectors).

### Changed

- __#2743, #2750__: the agent kit synced to v1.15.0.

## [5.53.0] - 2026-12-10

### Planned

- Future enhancements

### Added

- __#2723 (#2732)__: an admin-only report that counts email rows with no sign-in link record, with no names, addresses or row ids, so the third check of #2720 can be run on a live instance without reading the owner-only channels and consent folders.

### Fixed

- __#2725 (#2730)__: the `@jwilleke/ngdpbase-types` package ships `sqliteBackupWorker.js` and `backupVerifyWorker.js`, so an add-on's test can call `createBackup` instead of failing with `Cannot find module .../sqliteBackupWorker.js`. The types build now takes a backup of an add-on database from the built package.
- __#2258 (#2731)__: an administrator's raw-frontmatter save is decided in the vault the provider will place the page in, so a save that names another user as author is refused by the container rule and no longer lands in that user's vault.
- __#2733__: an add-on can no longer set `ngdpbase.auth.magic-link` keys, `.enabled`, `.auto-provision` and `.registration.default-role` included, in its `config/default-config.json` or its `package.json` `domainDefaults`. They are site-owned like the other auth keys.

## [5.52.3] - 2026-12-09

### Planned

- Future enhancements

### Fixed

- __#2682 (#2717)__: the page parse cache key now carries the viewer's effective sign-in level and whether their step-up is fresh. Two sessions of one account at different levels no longer share one cached render, so a password-only session is not served the text a passkey session was allowed to see under a `subject:aal` condition. Each level renders once per cache bucket.

## [5.52.2] - 2026-12-09

### Planned

- Future enhancements

### Fixed

- __#2702, #2703 (#2720)__: email sign-in now reads the `channel-signin-link` consent. An address with sign-in links turned off, or added for notices only, no longer gets the email sign-in link, and the email second step of a password sign-in lists and sends to only addresses with links on. A refusal is written to the audit log (`channel-refuse`, `why: signin-link-off`). An account whose only email second factor was enrolled after #2663 and before this release has no consent record, so it signs in with the password alone until its holder turns the link on.

## [5.52.1] - 2026-12-09

### Planned

- Future enhancements

### Fixed

- __#2712, #2715__: a plugin inside an `Insert` or `include` now passes its cache topics up to the host page, so a posted notice shows in the Notices block on a page such as The Fairways Home at once, where it used to wait for the cache entry to expire.

## [5.52.0] - 2026-12-08

### Planned

- Future enhancements

### Added

- __#2662, #2697 (part of #2629)__: the channel consent scopes, one for notices and one for sign-in links, with wording pages, `withdrawOwn`, and `statusFor` and `removeAccount` that show them.
- __#2663, #2699 (part of #2629)__: a __How we reach you__ section on `/profile` and the `ChannelManager` behind it: email and in-app channels, address verification, a per-account preference file, a choice of preferred sign-in address and a carry-over of existing sign-in addresses. An address counts as a way into the account only while its sign-in consent is on. See `docs/managers/ChannelManager.md`.
- __#2570, #2710 (slice 12 of #2391)__: the Fairways Home page recipe in `docs/demo/the-fairways-home-recipe.md`, with sample copy, placeholder photos and an end-to-end test that builds Home from the recipe's page bodies. The `fairways` theme gets readable button labels and a photo grid.

### Changed

- __#2705__: root dependencies bumped, 21 minor and patch updates.

### Fixed

- __#2690, #2691__: `./server.sh update all` refuses before it stops any site when a checkout's `data/.env` is unreadable or `.husky/_` is not writable, naming the file. Restarts use `TMPDIR=/tmp` when it is writable, so a start no longer fails with `Could not create PID lock: EACCES`.
- __#2690, #2692__: the app keeps each site's `data/.env` at mode 640 (group-readable) on every start, so operators in the service group can run `update all`. It was tightened to 600.
- __#2693, #2696__: a PUID/PGID mismatch that comes only from `data/.env` is a warning naming the file and the real ids; a mismatch set in the process environment still refuses to start.
- __#2700, #2701__: `server.sh` no longer exports PUID/PGID read from `data/.env`, so `update` on a site whose file differs from the pm2 user no longer hits the #1693 refusal.
- __#2704, #2707__: `ChannelManager` refuses a preferred sign-in address whose sign-in setting is off, ignores a stored one that is no longer usable, and clears the preference when sign-in links are turned off.

## [5.51.0] - 2026-12-06

### Planned

- Future enhancements

### Added

- __#1707, #2683 (part of #1549)__: a text-message channel. One `SmsChannel.send` door refuses a send when no transport is configured, limits sends per number and audits every outcome with the number cut to two digits. Nothing sends until an operator sets `ngdpbase.sms.transport`; see `docs/admin/SMS-Channel.md`.
- __#1547, #2685__: a Twilio Messaging transport (`twilio`) for the text-message channel. Off until `ngdpbase.sms.transport` is `twilio` and the account SID, auth token and a sending number or Messaging Service are set. The auth token is a secret setting; use a `$TWILIO_AUTH_TOKEN` reference.
- __#1548, #2684__: an Android gateway transport (`android-gateway`) that sends through a phone running SMS Gateway for Android. Off until `ngdpbase.sms.transport` is `android-gateway` and its three settings are filled; the username and password are secret settings.
- __#2568, #2681__: the `CalendarAgenda` plugin (calendar add-on). `[{CalendarAgenda calendarId='a,b' days='7' max='5'}]` lists the next days' events from the named calendars, each with its source, "See all" and links to the calendars, and "Add an event" only for holders of that calendar's manage permission. A calendar the viewer cannot read adds nothing.
- __#2574, #2679__: the Insert plugin takes `show='signedout'`, which shows the inserted page only to a viewer who is not signed in.
- __#1533, #2644__: design for channel preferences and consent, in `docs/planning/channel-preferences-design.md`. No code.
- __#2599, #2600__: a design page for running every site as one service user shared by several operators on a direct install, linked from the direct-install section.

### Changed

- __#2669__: on `/profile`, contact details are separate cards (Name and email, Phones, Emergency contact, Home address, Mailing address, More about you), each closed with a summary of what is set. A refused value now keeps everything typed in the form and marks the box, where it used to throw the form away.
- __#2661, #2666__: the outbound-request guard refuses IPv4-compatible and translated IPv6 addresses and five more special ranges, by default and even with `allowedRanges` open to everything. An operator `denied-ranges` entry also matches an address as written. Public NAT64 and 6to4 addresses stay allowed.

### Fixed

- __#2657, #2671__: `js-yaml` is declared as a runtime dependency, so `Publish types package` builds again. It failed on the v5.49.0 and v5.50.0 tags with `pageFrontmatter.js needs js-yaml at run time`. The installed tree is unchanged.
- __#2648, #2678__: `./server.sh` reads `data/.env` only when the user can read it and prints one warning naming the file and the user otherwise, where it printed `Permission denied`.
- __#2642, #2673__: a link written as `[store/Title]` (for example `[default/2026-12-02 Journal]`) counts as a reference to that page, so the page lists the pages that link to it.

## [5.50.0] - 2026-12-04

### Planned

- Future enhancements

### Added

- __#2627__: the `TableOfContents` plugin. `[{TableOfContents}]` renders a list of links to the page's headings, where it used to print "Plugin 'TableOfContents' not found".
- __#2569 (slice 11 of #2391)__: styles for The Fairways Home page, every rule under `.fw-home-*` in `themes/fairways/css/home.css`. Nothing changes on a page until a later slice uses the classes.

### Changed

- __#2632__: archive reading and writing (add-on tarballs, encrypted site backups) moved to the tar 8 API, with `strict: true` on every create so a file tar cannot read fails the archive instead of being left out silently (#2638).

### Fixed

- __#2610__: a backup made on a filesystem with no file birth time lists the file's modified time as Created instead of 1/1/1970, and the dashboard's "last good backup" picks the newest backup.
- __#2621__: the Upload button in the Upload file dialog stays off after an upload until another file or place is chosen, so a second press no longer sends the same file again.
- __#2642__: a link to another page written as the site's own page address (absolute URL or `/vaults/...` path) now counts as a reference to that page, so vault and journal pages list their referrers.
- __#2587, #2616, #2618__: an add-on that gives an entry for a core role in `ngdpbase.roles.definitions`, or for a shipped sign-in method (`passkey`, `password`, `magic-link`, `totp`, `oidc:google`, `cloudflare-access`) in `ngdpbase.auth.factors`, or a factors list whose entries carry an `id` (#2618), in its `config/default-config.json` or its `package.json` `domainDefaults`, now stops loading at upgrade, and the start-up log names the role or method. Such an entry could lower `admin`'s sign-in level to a password alone. An add-on may still declare roles and sign-in methods of its own in `config/default-config.json`.
- __#2635__: `./server.sh update all` accepts a checkout owned by another user when its group is one of the running user's groups and the directory has group read, write and execute (the shared service-account layout). Anything else still skips as `owned by another user`, and root is still refused.
- __#2597__: a submission to an orphaned form is refused. A form whose add-on no longer provides it (removed, turned off, or failed to load) used to answer a submission with success while nothing was stored and no handler ran. The submit route now answers 409 with `{ ok: false, error }` and stores nothing, runs no handler, and a form its add-on still provides is submitted as before.

## [5.49.0] - 2026-11-30

### Planned

- Future enhancements

### Added

- __#2567 (slice 9 of #2391)__: each managed calendar has an "Add an event" form. With the forms add-on enabled, every calendar whose `workflow` is `managed` gets a form with the id `calendar-add-event-<calendarId>`, for a page such as `[{Form id='calendar-add-event-association-events'}]`. It asks for a title, date, start, end, place and description, and adds the event to that calendar. Only holders of the calendar's manage permission see it or can send it, the form cannot be pointed at another calendar, and it keeps no submission and sends no notice: the event is the record. The form's permission is set at each start, so after a calendar's `manage-permission` changes, holders of the new permission are refused until the next start. A calendar whose `manage-permission` is `form-submit`, which every role holds, is now read as naming none, like `calendar-read`. The forms add-on now rewrites an add-on's form at the same add-on version when its definition differs from the site's copy, so a form an add-on builds from the site's settings follows them at the next start; a form that has not changed is not rewritten.
- __#2550 (slice 4 of #2391)__: `Insert` can show nothing to a viewer who may not read the inserted page. `[{Insert page='X', denied='none'}]` (also `off`, `false`, `no` or empty) shows no text, no note and no page name when the page's audience or access rules leave the viewer out, and shows the same nothing for a page that is not found, so a refusal and an absence look alike. Insert already asked the page-read decision (private, audience, policy) for the viewer before this; what was missing was a way to hide the note, which names the page, and the Insert guide wrongly said audience was not checked. Without `denied` the note is unchanged, and so is a page with no audience. One host page can now show a section to signed-in members and nothing from it to a signed-out visitor; the page cache keeps one viewer's render apart from another's.
- __#2454 (slice 3)__: footnote sources now know which pages cite them, and a source is shown only to a person who may open at least one page that cites it. A source nobody cites yet is shown to people who may edit pages. A link saved on a footnote or a source has any `user:password@` part removed, never refused. Adding a source now needs the permission to edit pages, a source title over 300 characters, a link over 2048 characters, or a site's 2001st source is refused with a plain message, and a vault page never has its sources read. If a page's footnotes cannot be read, a source no other page is known to cite is hidden until they can, rather than shown as unused. No screen uses this yet.
- __#2548 (slice 3 of #2391)__: a form can require its own permission to submit. A form definition's optional `submitPermission` is the permission the submit route asks instead of `form-submit`, before it reads the body, and the form is drawn only for someone who holds it, so a signed-in person without it gets 403, a signed-out caller 401, and nothing is handled or stored. A name the site has not declared, or a site whose permissions cannot be read, leaves nobody able to submit or see the form; `form-submit` is never the fallback. A definition whose `submitPermission` is not a non-empty string does not load. The form builder keeps it when it saves a form. The schema route (`GET /api/forms/schema/:formId`) gives such a form's definition only to someone who holds the permission; anyone else gets the same 404 as for a form that does not exist. A page holding such a form is not cached at all, so a viewer whose permission changes without their roles changing is not served the old render (the cache already kept one viewer's page apart from another's). A form with no `submitPermission` behaves as before, its schema included.
- __#2546 (slice 2 of #2391)__: each calendar can name its own manage permission. A calendar's optional `manage-permission` setting (default `calendar-manage`) is the permission that lets someone add, edit and delete its events, so a group can look after one calendar without touching another. A holder of `calendar-manage` alone can no longer change a calendar that names a different permission. A name the site has not declared, or a value that is not text, leaves nobody able to change that calendar's events. Moving an event to another calendar now needs the permission of both. Cancelling a reservation, seeing private reservation details and the calendar admin page stay on `calendar-manage`, and so does every change to a `reservation` calendar and to an event that carries a `_private` block. A name everyone holds (`calendar-read`, `calendar-reserve`, `page-read`) is read as if the calendar named none; one marked read-only or not grantable leaves nobody able to change that calendar's events. A `calendarId` that is not text, `null` included, now answers 400 on create and edit (`POST /api/calendar/events` with `"calendarId": null` used to file the event on `default`; leave the field out for that). An event's `url` must now be empty, relative, or start with `http:`, `https:` or `mailto:` (400 otherwise), and an address stored before that is left out of what the API returns, so a calendar's own manager cannot plant a script link; a relative address with a colon before its first slash, such as `Page:Name`, reads as a scheme and is refused (write `./Page:Name`), and `url: null` answers 400 (send `""` to clear a url). An event's `organizer` must now be text without a line break or other control character, and `start` and `end` must be dates (400 otherwise), because a line break in an organizer could add a line of the writer's choosing to the `.ics` feed and a `start` that is not a date made the whole calendar's feed answer 400. The feed now drops control characters from every text it writes (title, location, description, organizer, id), so a value stored earlier cannot add a line either, and it leaves out an event whose dates it cannot read instead of failing for the whole calendar. A `start` or `end` must also be in the years 0 to 9999 (a date such as `+275760-09-13` used to be accepted and made the whole calendar's feed answer 400); a start with no end needs an hour before the end of the year 9999, and an `end` of `""` or `null` is refused on edit as on create. A `url` with a line or paragraph separator (U+2028, U+2029) is refused like any control character. The feed writes an organizer's display name as a quoted string (double quotes dropped), so a name with a quote, comma, colon or semicolon cannot add a parameter, and an event it leaves out is logged by calendar and event id, never by its text. A calendar that names none behaves as before, so no site changes until it sets one.
- __#2534__: The search page has a Delete button on a file in the site's own files, for the person who uploaded it and for anyone who may delete files. Its confirm box names the pages that still use the file (only pages you may open, at most 10, the rest counted) and the delete still goes ahead if you confirm. The delete itself is the existing one, and the server now allows the uploader of a shared file as well as holders of the delete permission, with no new permission; an explicit deny, an agent token, share link or proxy, a signed-out request and a file in a vault keep their existing rules. Renaming or replacing a file is [#2536](https://github.com/jwilleke/ngdpbase/issues/2536); deleting from the Media Manager is [#2537](https://github.com/jwilleke/ngdpbase/issues/2537).

### Changed

- __#2523 (slice 4 of #2247)__: the Shared links page has an all-users view for managers, at `/my/shares?view=all`. Revoking another user's link, of either kind, now needs the permission "See and revoke everyone's shared links" and nothing else. For tag links it replaces the system-administration permission and the permission to revoke shared links. A site that uses the default administrator policy sees no change. A site where a custom policy gives system administration to someone without the new permission loses that person's ability to revoke other users' tag links until the policy grants it. The view lists each owner, the area name and the number of pages, with no page titles and no addresses, and opening it is not recorded; stopping a link is, naming the manager and the owner. The administrator dashboard's link to the view shows only to someone who holds that permission; anyone else sees a line naming it. The old all-shares page at `/shares` now redirects to the all-users view, and the permission "Revoke share links through a token or proxy" (formerly "Revoke your own share links") now applies only to a token or proxy acting for the person who made a link.

### Fixed

- __#2443__: the page converter repairs the three leftover link shapes `[text]|url|target='_blank']`, `word|url|target='_blank']` and `url|target='_blank']` once the opening bracket is gone, giving `[text](url)`, `word url` and `url`. It runs in `fix-page-markdown`; pages are changed only when that step is applied.
- __#2315__: `npm run lint:signed-out-writes` names a write route that is added inside `WikiRoutes.registerRoutes` (or in an add-on) and is neither on the signed-out list nor in the committed `scripts/known-write-routes.json`, with its file and line. Before, such a route was refused signed out by the gate and nothing said so. After adding or removing a write route, run `npm run inventory:routes -- --known` and commit the file.
- __#2494__: more admin pages stop showing the system's own error text. The raw editor, proxy access, shared folders and their recovery words, creating a user, the backup key, vault repair, deleting an attachment, the streaming import, add-on update, linking a contact and starting a job now say in a sentence what failed and what to do, and the full error goes to the server log. A refusal written for the person (a shared folder that already exists, a role that could not be given, an end date in the past or a locked private store when giving proxy access, a raw save the page rules refuse) is still shown as it is. When a new user is created but the invitation fails, the administrator is told the user exists and no invitation was sent. An import from a web address whose site is down, gone or too busy now says so, instead of the general sentence. A page or version that is not found, and a deleted page that cannot be put back, no longer show file paths. A refusal the server makes on purpose (a rename or delete that is not allowed, a title that is taken, a passkey that cannot be added) now leaves one line in the server log.
- __#2359__: four small security follow-ups. A page form sent with a lost session (a cleared cookie, or a session the server no longer holds) now goes to sign-in and back to the page, instead of showing a plain-text refusal; JSON callers and signed-in callers keep the refusal. A signed-out file upload is refused before any of the file is read. A signed-in caller without edit rights now gets the same answer from the page-conversion requests for a page that is not there and one that is. The log now gives a line its own place only for the frames of a real stack trace: a line inside an error message that merely looks like a frame stays on the message line.
- __#2540__: the Shared links page now shows a link that an administrator stopped as "Page not available (404)", as the administrator's confirm and the sharing guide already said. It read "Page no longer available".
- __#2532__: `./server.sh update` and `update all` do nothing when the site is already at the latest commit and its build matches it: no install, build or restart (a site that is stopped is still started, without a build), and `update all` lists the site as `unchanged` in its summary. A successful build now records its commit in `dist/.built-from`; a site without that file, with a failed build, or with a build of another commit still rebuilds. A site built before this release rebuilds once on its next update.

## [5.48.0] - 2026-11-25

### Upgrade notes

- __#2519__ — a site that is already held by git needs this once, in its folder, before its first update: `git checkout -- package-lock.json`. After that, `update all` keeps the lockfile clean.

### Added

- __#2468__ — new admin page "Page building speed" at `/admin/parser-performance` (a button next to Logs on the dashboard, for holders of `admin-read` or `admin-system`). It sums the kept checks for the last hour, 24 hours, 7 days and 30 days: typical, slowest 1 in 20, slowest and average, with the number of checks in each column heading, for the time to build a page, the share served from stored copies and the share that failed. In the stored-copies table of those sums, the slowest 1 in 20 and slowest rows show the lowest values, so in all three sums tables they mean the worst builds. The stored-copies column of the earlier warnings does the same, and that card's note says so. At start-up the parser copies the numbers from the old "MarkupParser Performance Alert: ..." notifications to `legacy-alerts.json` in the history folder, shown on the page as earlier warnings, and then deletes those notifications; a restart in between loses nothing and imports nothing twice. The recovery line for the share served from stored copies now says "below the lowest allowed". A check with no usable date (or one that cannot exist, such as 9999-99-99) is dropped with a warning, and a check after a half-written last line starts on a new line. Only the three old alert titles, matched whole, are copied and deleted, with the new `NotificationManager.removeByTitles`, which no route can reach. The page reuses its sums for a minute, so many page views read the files once. A site with no folder for the checks, or whose folder could not be made, gets a notice with the step to take and no tables. This replaces the 5.47.0 line that said notifications an earlier version saved are left as they are: from this release they are copied and then deleted.

- __#2521__ — a new permission, `share-manage-all` ("See and revoke everyone's shared links"), held by administrators through the policy `admin-share-manage-all`. It is a separate policy, not an edit to `admin-full-access`, so a site holding a stored copy of `admin-full-access` still receives it. A site with a custom policy for administrators grants it to whoever it chooses; the Roles and Permissions page shows it as held by administrators and no one else. It needs no fresh sign-in and does not depend on "admins can enter private areas". Nothing uses it for a screen yet. When an administrator revokes another user's tag link at `POST /shares/:id/revoke`, the `share-revoke` audit record now carries `byManager: true` and the stored link gets a `revokedByManager` flag naming nobody. The `share-revoke` permission is unchanged and stays grantable, because a token or proxy acting for a link's maker still needs it. Nothing for you to do.

- __#2483__ — Admin → Backup now shows six collapsible status cards, with Auto Backup first, so you can see what the backup is doing and fold away the parts you do not need.

### Changed

- __#2522__: a new Shared links page at `/my/shares` lists every link you made, tag links and private-area links together, and the Profile card counts the same rows. A link an administrator stopped shows as "Page not available (404)". The help page "Share Links" is now "Shared links". `/shares?keyword=X` redirects to the new page; `/shares` still shows an administrator every user's tag links. Anyone who made a shared link can now always revoke it when signed in at their own browser: before, the maker of a tag link also needed the permission to revoke shared links, and the maker of a private-area link needed the permission to manage their profile. An agent token or a proxy acting for the maker still needs those permissions.

- __#2520__ — "My Links" is now called "Pinned pages" wherever you see it: the sidebar heading, the page menu ("Add to pinned pages", "Remove from pinned pages"), the Profile and My Contributions cards, the list page's title and browser tab, and the messages after you pin or unpin a page. The address `/my/links`, your pinned pages and the `[{MyLinks}]` plugin keep working as before, so nothing needs migrating, and a link on a page, or a bookmark, that still says "My Links" opens the renamed help page instead of showing a red link to create a new one. The "My Links" help page is retitled "Pinned pages": a site that never edited it shows Update ready under Admin → Required Pages and takes it with Sync; a site that edited its copy is asked, and until its admin chooses, that help page says "My Links" while the screens say "Pinned pages".

### Fixed

- __#2514__ — the upgrade clean-up of old `access:` limits now reaches pages in a person's vault. The start-up scan and the sign-in pass listed pages with the page provider's list, which leaves the vaults folder out, so a vault page with an old limit such as `edit: [admin]` was never counted in Admin → needs attention, never given an Author Lock, and had no copy made in `upgrade-backups`. The start-up scan now counts every vault page it can read (never named), and the sign-in pass converts the signed-in person's own vault pages, with a copy first. Another person's vault is still never looked at, and a closed (encrypted) vault is not listed until it is open. A person with a vault that could not be opened at sign-in is not marked as done, so the pass runs again at their next sign-in and when they unlock the vault. The copy made first of an encrypted page is its stored bytes, so it stays encrypted and restores the page, and no page name or file path is written to the log. A damaged vault is skipped alone. Nothing for you to do.
- __#2528__ — in Admin, the calendar read rule is no longer flagged as letting everyone use every page. The rule only covers calendars, so the warning was wrong and is gone.
- __#2519 (#2527)__ — updating a site no longer leaves `package-lock.json` changed. `update all` keeps the file as committed, so a site held by git stays clean after an update (see the upgrade notes for the one-time step).

## [5.47.0] - 2026-11-25

### Upgrade notes

- __#2466, #2478, #2511__ — on its first start after upgrading, a site that came from 5.42 or earlier converts its leftover priority and access limits. At start, the update removes the old `priority` from your own access rules (each logged, the file copied first to the `upgrade-backups` folder of the data folder) and converts a page's old `access:` limit to an Author Lock only where it limited editing to administrators alone and the page's author, if it has one, is an administrator. Since #2255 the old `access:` has not been read, so this narrows who can edit such a page today: a page that any editor could change now only its author and administrators can change, and nothing else about the page changes. Pages with no exact match are left as they were and stay in Admin → needs attention. A private page is not changed at start-up, because the system may not write one: when its owner signs in, the same conversion runs on their own private pages, as them, through their own permissions, with a copy first, once for each person, and without slowing the sign-in; the count of private pages left in Admin → needs attention drops as owners sign in. Whether a page's author is an administrator is now asked of the site's permission check (#2511), so a page by an administrator whose role comes from the permission check is converted too. Pages in a person's vault are converted when that person signs in, only when the page's author is the vault owner. __Pages in an administrator's vault are not converted yet:__ they stay in Admin → needs attention until a later release (#2514). A page that could not be judged at sign-in because a lookup failed (the identity store, the user store, or the access rules not loaded yet) is tried again at the next sign-in. The copies in `upgrade-backups` are never removed, and a copy of a private page keeps its text there: delete them by hand once you no longer need them. Nothing for you to do; running again changes nothing.
- __#2391__ — the calendar API and the `.ics` feed now honour each calendar's `visibility` setting, as the calendar view's settings already described. A calendar set to `authenticated` shows its events to signed-in accounts; one set to `private` shows them to holders of `calendar-manage`; a configured calendar with no `visibility` is visible only to holders of `calendar-manage`, the same as a calendar the configuration does not name. __Upgrade note:__ after upgrading, set `visibility` on every calendar (`public`, `authenticated` or `private`); a calendar left unset is visible only to calendar managers, and the calendar admin page names it. A site's `clubhouse` calendar needs an entry under `calendars` with the `visibility` its members should have. A calendar set to `enabled: false` is left out of the API, the `.ics` feed and the marquee text. The marquee text applies the setting for the viewer. A changed `visibility` or `enabled` applies on the next request, with no restart. A calendar app that cannot sign in to the site can subscribe only to a public calendar's `.ics` address. The Clubhouse reservation form now checks the same settings: it reserves only on a calendar that is enabled, has `workflow: reservation` and that the person may see, and otherwise answers "This calendar does not accept reservations." For a submission held for review, the reviewer who approves it is the person checked. Cancelling a reservation you may not cancel now answers 404 "Reservation not found", the same as for an id that does not exist. The add-on adds one permission, `calendar-read`, granted to every signed-in account.
- __#2495__ — the backup folder is its own setting on Admin → Backup, no longer a row in the Auto Backup form. It is checked and made when saved, and checked again before every backup. A folder the site cannot reach is refused on save, where before any path was saved, and a failed backup says what is wrong in plain words.
- __#2454__ — footnote links: an address that is not `http` or `https` shows as plain text, including one stored before this release. A save with such an address is refused with a plain message.
- New settings: `ngdpbase.markup.performance.history.dir` (`${FAST_STORAGE}/parser-performance`, listed as sensitive) and `ngdpbase.footnotes.sources.storagedir` (`${SLOW_STORAGE}/footnote-sources`). No setting and no route is removed; the Recent Activity panel is gone from the admin dashboard (#2469).

### Added

- __#2454 S1, S2 (#2475, #2480)__ — shared footnote sources. A source is a title and an `http` or `https` link, stored as one file in the new `footnote-sources/` folder (`ngdpbase.footnotes.sources.storagedir`). A footnote can carry an optional `sourceId`; while the source exists, the footnote shows the source's title and link. A vault page refuses a `sourceId`, and a page that moves into a vault gets its sources written into the footnotes as plain title and link. The folder is its own optional backup part, so a backup made before this release restores as before. Creating a source writes a `footnote-edit` audit record that holds only its id. There are no screens in these slices.
- __#2391 S1 (#2479)__ — the `calendar-read` permission, and calendar visibility in the API and `.ics` feed (see the upgrade notes).
- __#2477__ — design for shared links, `docs/design/shared-links.md`: no code.

### Changed

- __#2482__ — Admin → Media Management: the automatic scan line is renamed, its last run is kept across a restart, "Last reindex" is the later of the last Reindex and the last Rebuild, and an empty line says "Not run since the server started".
- __#2508__ — 40 responses in the routes now send a plain sentence instead of the error's own text (`ENOENT: no such file…`); the full error goes to the server log once. Status codes and the shape of the answer are unchanged (part 1 of #2494).
- __#2486, #2487, #2450__ — dependency updates (`ts-ics` 2.4.9 in the calendar add-on, 19 root minor and patch updates) and the kit sync to v1.15.0.
- __#2468 (#2503)__ — the parser's once-a-minute page building check is now kept: each check appends one line (time to build a page, share served from stored copies, share that failed, pages built) to a file for the day under the new setting `ngdpbase.markup.performance.history.dir` (default `${FAST_STORAGE}/parser-performance`), and files older than 30 days are removed. The share served from stored copies and the share that failed are now the minute's own, not totals since start-up, so a low-traffic site may see its limit crossed more often than before. Crossing a limit now writes one warning log line and coming back under it one info line; the parser no longer saves a notification each minute it stays over. Notifications an earlier version saved are left as they are. The limits and their defaults are unchanged.
- __#2469 (#2476)__ — the admin dashboard no longer shows the Recent Activity panel, which listed two made-up lines.

### Fixed

- __#2507__ — a plain form post refused for a stale sign-in (Reset configuration, add-on Enable or Disable) goes to the confirm-it-is-you step instead of a page of raw JSON; a script request still gets JSON. Reset configuration is not redone after the confirmation: the page asks to press Reset again.
- __#2499__ — Revoke's sign-in prompt no longer says what you typed is kept, because the form holds nothing typed.
- __#2432 (#2506)__ — a restart no longer fails with "Cannot create role 'vault-owner': a file already exists" when the organization id differs from the one the role file was written under; later role changes work too. One warning per role and run names both ids.
- __#2454 S1 (#2475)__ — an edited footnote shows at once on a cached page, because every footnote write now tells the page cache.

## [5.46.0] - 2026-11-21

### Upgrade notes

- __#2441__ — the old takeout import route is removed. Takeout imports now go through `/import` with the private-store receiver. `POST /my/takeout/import` is gone, and so is the setting `ngdpbase.stores.import.maxsize`: a site that set it can delete it. A takeout keeps the old limits through three new settings next to the engine's: `ngdpbase.import.engine.takeout-zip-max-entries` (65,534), `takeout-zip-max-bytes` (256 MB unpacked) and `takeout-max-file-bytes` (256 MB a file). Every other import keeps the engine's limits: 10,000 entries, 256 MB unpacked and 100 MB a file. Each import saves a report page in the store, named with the date and time and ending in -import-report. A site that had raised `maxsize` above 256 MB must raise all three of `takeout-zip-max-bytes`, `takeout-max-file-bytes` and `ngdpbase.import.engine.upload-max-bytes` to that value (#2187).
- __#2448__ — an import now counts what its zips unpack to, and how many files they hold, across the whole upload (zips inside zips included) against `zip-max-bytes` and `zip-max-entries`, where each zip used to get the limits to itself; over either, the whole upload is refused and nothing is imported, and the names of the files count toward the size too.
- __#2403, #2409__ — a CSV export of an add-on's list now writes every row, whatever `max-items` and `max-bytes` say. Nothing to change in configuration. One new setting: `ngdpbase.display.line-length` (`short` or `full`, default `full`). Sites on the Fairways theme keep short lines until their own config says otherwise.
- __#2414__ — the add-on start-up reseed is removed. A site with `ngdpbase.addons.page-reseed` on no longer gets add-on pages refreshed at restart; those pages show __Update ready__ in Admin → Required Pages Sync until an admin presses __Sync All__. The start-up log carries a one-line warning while the key is still true.
- __#2415__ — with `ngdpbase.vaults.admin-access` true (the shipped value), an administrator can now open and save pages in another person's unencrypted vault, and each visit is recorded. An encrypted vault stays closed to them. Set the key to false to keep administrators out.
- __#2437__ — Push to Source is hidden on a site that is not a source checkout, and refused if requested. Admins on a source checkout see no change except a one-line question before it runs.
- Nothing else to do. New settings: `ngdpbase.display.line-length` (`full`), `ngdpbase.export.engine.csv-max-cells` (20000000), `ngdpbase.import.engine.takeout-zip-max-entries` (65534), `takeout-zip-max-bytes` (268435456), `takeout-max-file-bytes` (268435456) and `ngdpbase.access.narrowed-role-writes` (empty list). Removed setting: `ngdpbase.stores.import.maxsize`.

### Added

- __#2399__ — each person can choose short lines or full width in Profile → User Preferences → Line Length, and each site sets the default with `ngdpbase.display.line-length`. Signed-out visitors see the site's setting. Pictures follow the text width. A theme sets how wide "short" is with `--ngdp-short-measure`, default `36em`; Fairways sets `32em`, as before.
- __#2447__ — a web address typed into a page or a comment as plain text, such as `https://example.com`, now shows as a link that opens in a new tab, also when it is in quotation marks. An address in code, or written `\https://example.com`, stays text. Only `http` and `https` addresses become links, never bare domains, mail addresses or `ftp:`.
- __#2440__ — a link written as `[text](https://example.com)` now looks and behaves like the pipe form: it opens in a new tab with the external-link style. Import no longer rewrites it into the pipe form, so this is the form to write.
- __#2407__ — access policies can read attributes of vaults and shared folders. A page has two new attributes, `encrypted` and `vault-owner`, read from the vault it is in (`vault:encrypted`, `vault:owner`); they are missing for a page in no vault. A policy that names the `vault` or `shared-folder` type may read the attributes declared on it (#2261).
- __#2414, #2431, #2435__ — Admin → Required Pages Sync shows one of six plain states for every required page, in the core list and the add-on list (#2389):
  - Same as shipped, Update ready, Edited here not confirmed and Both changed. A page with no stamp is no longer replaced, and __Sync All__ updates only the pages that are __Update ready__.
  - __Keep edited version__ in the Review dialog marks an edit as meant for this site (Kept for this site; Kept, needs your review when the shipped page changes later). The mark is three front-matter keys and changes neither the text nor the last-modified date.
  - Each row says which release its copy came from ("Your copy: v5.43.0") and each section header says "This release: v5.46.0". The editor banner on a shipped page now says changes stay on this site.
- __#2446__ — a settings form keeps what was typed across the fresh sign-in prompt. The New token form on the profile page and the Admin → Configuration forms are filled in again after sign-in, and a note says so. Passwords and secret settings are never kept.

### Fixed

- __#2270__ — a site that had removed page-delete, page-rename or page-edit from its copy of the editor, contributor or demo-administrator rules no longer gets them back on General pages and on pages people write themselves after updating. The category rules leave out what the site's own copy left out. The next save of the site's configuration file (any setting) records it in a new setting, `ngdpbase.access.narrowed-role-writes` (role and write pairs), and Admin → After updating says which role is affected until then. The pairs are left out of every category rule in force, so a rule a later release adds is narrowed too, and deleting or editing a category rule in Admin → Configuration does not give the write back. Take a pair out of the setting to give a role that write again; that works after any save of the rules in Admin → Configuration, because the rules are stored without what the narrowing did to them. A save never takes a write the site did not remove and never gives back one it removed or deleted: the second rule shown for a role is folded back into its rule only when saved as shown and only while the rule itself is unchanged apart from its name and description, so renaming the rule or rewording its description keeps editors' remaining writes; any other edit to the rule (actions, resources, a page category, its effect, its id) keeps the second rule separate and still limited, and deleting or editing the second rule is kept as saved. A rule of the site's own that grants a narrowed role the write is left out too, and Admin → After updating names it. A pair that cannot be read (a role in capitals, a misspelt write) is refused when saved in Admin → Configuration, and in a hand-edited file it is logged and shown in Admin → After updating instead of being read as empty. Reset to defaults clears the pairs; a restore brings them back. Sites that narrowed nothing decide as before, whichever setting is saved. A site that saved its configuration on 5.43.0 to 5.45.0 after narrowing a copy is not detected: its saved list shows nothing of the narrowing, so its editors, contributors and demo administrators keep the page writes the category rules give them, and the site should check its rules in Admin → Configuration.
- __#2408__ — a CSV export of an add-on's list is no longer cut short: `ngdpbase.export.engine.max-items` and `ngdpbase.export.engine.max-bytes` apply to page, file and search exports, not to records exported as CSV. `ngdpbase.export.engine.csv-max-columns` still applies. A new `ngdpbase.export.engine.csv-max-cells` (default 20000000, records times columns; an admin can raise it, each extra 10 million cells costs about 0.35 GB of peak memory) is checked before the table is built, so a sparse list can no longer run the server out of memory ([#2410](https://github.com/jwilleke/ngdpbase/issues/2410)); a finished export over `max-held-bytes` is refused and not kept. An add-on's `recordExport` now gets `count` and at most the first 200 item names ([#2411](https://github.com/jwilleke/ngdpbase/issues/2411)), and the size of the items is worked out once per run ([#2412](https://github.com/jwilleke/ngdpbase/issues/2412)).
- __#2269__ — after an update, a page that still carries an `access:` limit on who can read, change or otherwise use it is listed in Admin → needs attention, with how many and which pages and what each limited, so the administrator can move each limit to the page's Audience or Author Lock or to an access rule. The list is checked on every start after the shipped pages are in place, is kept current as pages are saved or deleted, and is not replaced by (or a replacement for) other needs-attention items such as a vault that could not be opened. The site stopped reading `access:` in 5.43.0, so those pages follow the site's access rules; nothing about who can read or change a page changes here. The old `{ edit: [admin] }` that install added to shipped pages is left out only on pages outside `general`; on a general page it is a limit someone set, and is listed. Private pages are counted and not named, with a line asking each page's owner to set the limit again.
- __#2415__ — an administrator is no longer told "page does not exist" for a page in another person's unencrypted vault when `ngdpbase.vaults.admin-access` is true. The admin raw editor and the admin diff view ask the same vault check, and with the key false a non-owner is refused (#2413).
- __#2438__ — a page no longer shows the internal `data-jspwiki-placeholder` text, or loses code, when code sits in an indented block, in a fence after a quote inside a list item, or in a span across link brackets (#1726). Text indented four spaces after a blank line now shows as code, as in CommonMark.
- __#2453__ — links that lost their opening bracket in the JSPWiki import, such as `text|https://…|target='_blank']`, are repaired by the link-leftovers step instead of showing as one long broken link (#2451).
- __#2461__ — a link written by hand in a comment, such as `[x](https://a.com/?a=1&b=2)`, keeps its `&` and opens the page that was typed (#2449). The same fix applies to page text.

### Changed

- Docs: the access-policy worked example starts a fresh site, without an `audit` entry that put a copied example into maintenance (#2429, #2426); the access-policy guides cover the 7-row decision table, the search budget and resource attributes, and the planning doc is deleted (#2416, #2261); the design for Required Pages Sync states (#2402); SETUP.md explains the two `.env` files, and the bootstrap guide and the comments in `server.sh` and `ecosystem.config.cjs` now match the code (#2455, #2452).
- CI and tooling: 19 dependency updates in the root group (#2421), `actions/cache` 4 to 6 (#2420), and the agent kit synced to v1.15.0 (#2434).

### Removed

- `POST /my/takeout/import`, with `ImportManager.importOwnStoreTakeout` and `src/utils/privateStoreImport.ts`. The download page now links to `/import?receiver=core.private-store`, which does the same job through the import engine (#2187, #2118).

## [5.45.0] - 2026-11-14

### Upgrade notes

- Nothing to do. One new setting: `ngdpbase.export.engine.csv-max-columns` (default 1000) limits the columns in a CSV export (#2395).

### Added

- __#2395__ — add-ons can offer __Export__ on their own lists as a CSV file, under each add-on's own read permission (#2174, slice 3). A manifest declares `exportSources`, and an add-on registers one with `host.registerExportSource`. The new types are published to npm with this release as `@jwilleke/ngdpbase-types`. New key `ngdpbase.export.engine.csv-max-columns`, default `1000`, limits the columns in a CSV export.
- __#2398__ — the Trail button shows on every page that has the left menu. Admin and other screens now show the Trail under their heading.

### Changed

- The in-page breadcrumb is removed from Required Pages Sync and from the diff screen, since the Trail replaces it (#2398).
- Dashboard items for a missing consent version and for unencrypted files in a vault now say where to fix them (#2394).
- Docs: Fairways site design notes (#2392).

## [5.44.0] - 2026-11-12

### Upgrade notes

- __#2374__ — the old Export screen is retired. `/export` now sends you to search. To export, search for what you want and choose __Export these results__ (shown only when signed in). The saved-exports list is gone: the `/exports` page, and the download and delete links it had. Files already in the exports folder stay where they are, and `ngdpbase.directories.exports` is unchanged, but no screen lists them any more, so copy or remove them on the server if you want them. The More menu's Export item, the dashboard's Export Data button and the two help pages Export and Export Data are gone too.
- __#2380__ — `POST /export/html/:page` and `POST /export/markdown/:page` are removed and now answer 404. A script that posted to them must change. Use __Export this page…__ on the page, or search export.
- __#2314__ — a write from someone who is not signed in is refused before any route runs. __Check:__ if your site let visitors edit, comment on or create pages without an account, they now have to sign in first. The default rules never allowed it, so only sites that added such rules are affected. A script that posts without signing in must send a token. Signing in, registering, resetting a password, the contact form and a form add-on's public form still work signed out. Signed-out uploads, ingest and capture are always refused (#2296). An add-on of your own with a public form must list its route with `host.allowSignedOutWrite` (#2298).
- __#2330__ — access policies follow XACML 3.0 in lowercase (#2332). __Check:__ if you wrote your own policies in `app-custom-config.json`, or run an add-on of your own that ships policies, rewrite any that use a `condition` or a `priority` __before__ you update. An old-style condition is refused when you save in Admin → Configuration and reported at start-up by policy id. A deny written the old way always applies and an allow written the old way never applies, so leaving one can lock people out.
  - A condition is one function named for its XACML function, with an array of arguments, and `datatype` is required on every attribute and value. Before: `{ "attribute": "subject:department-id", "equals": "sales" }`. After: `{ "string-equal": [ { "attributeid": "subject:department-id", "datatype": "string" }, { "value": "sales", "datatype": "string" } ] }`.
  - Operators: `equals` is `string-equal`, `integer-equal` or `boolean-equal` by type; `not-equals` is `not` around that; `in` is `string-is-in` or `integer-is-in`; `greater-or-equal` is `integer-greater-than-or-equal`; `less-or-equal` is `integer-less-than-or-equal`; `any-of` is `or`; `all-of` is `and`; `not` takes an array of one condition. A right-hand string that named an attribute (`"equals": "subject:id"`) is now `{ "attributeid": "subject:id", "datatype": "string" }`. The full table is in [docs/access-policies.md](docs/access-policies.md).
  - `priority` is removed from policies. A leftover one is ignored and named once at start-up. It changes nothing, since a deny has overridden any allow since #2255.
  - A policy with the older plural `conditions` array (non-empty) limits no access, because nothing reads it. It is named at start-up and when you save, and not refused (#2334, #2342). Move the rule to `condition`.
  - New key `ngdpbase.access.rule-combining-algorithm`, shipped `"deny-overrides"`, the only value accepted. Any other value is refused on save, and at start-up the site reports it and does not start. If you set it, set it to `"deny-overrides"`.
- __#2313__ — after you update, the first start runs a set of run-once checks, and anything that needs a decision appears in __Admin → After updating__. __Check:__ open that page after the first start. The dashboard's "Access policies need review after the #2255 upgrade" notice is gone; pages nobody can edit are now the first item on the new page, with a button that lets administrators edit them. A second item names any allow rule that lets signed-out visitors, or every signed-in user, change pages (#2301, #2299).
- __#2364__ — if passkeys are on but the site address is not https (and not localhost), Admin → After updating says passkeys can't work and offers __Turn passkeys off__. Nothing turns them off by itself (#2341). __Check:__ set the site address to https, or press the button.
- __#2308__ — `./server.sh update` now refuses a checkout that has files marked assume-unchanged or skip-worktree, and a sparse checkout, and lists them, because a failed update's rollback could overwrite edits `git status` does not show. If it refuses, undo the mark with `git update-index --no-assume-unchanged <file>`, or update a sparse checkout by hand. __`./server.sh update all`__ is new in this range (#2297). It updates every ngdpbase checkout PM2 runs and reads no policy or pin file. Nothing runs it on its own, so run it with `--dry-run` first and read what it would skip. If another updater (cron or a script) also updates these checkouts, decide which one owns each.
- __#2324__ — add-ons that keep records for one person can now ask core who owns a record and what a list may show (#1823). Nothing changes for add-ons already installed. An add-on author declares resource types named `<slug>-…`, and for a type with an `owner`, only that person (or someone acting for them under a proxy grant) is allowed.

### Added

- __#2366__ — __Export these results__ on the search page downloads one zip of every page and file you may read from that search, in the format you choose (#2174). Signed-out visitors see no button. A limit leaves matches out and says how many. New key `ngdpbase.export.engine.max-items` (default 200) caps pages and files together; `ngdpbase.export.engine.max-bytes` (25 MB) still caps the zip.
- __#2313__ — "After updating" in Admin: run-once checks and a page that lists what needs a decision, in plain words (#2313, #2364). See [docs/managers/UpgradeCheckManager.md](docs/managers/UpgradeCheckManager.md).
- __#2370__ — on the dashboard item "Access policies need review", each deny rule has a __Mark as checked__ button. It hides the item until that rule changes and does not change what the rule does. It needs permission to change configuration. The marks are kept in `ngdpbase.access.checked-denies`.
- __#2300__ — environment attributes in policies: `ngdpbase.access.environment-attributes`, with `environment:is-business-hours` shipped from `schedule:business-hours`, and a `config:<key>` source that reads a yes/no setting (#2261). A `config:` source may name any setting, secrets included, so only give policy-editing permission to people you trust. The value is never written to a log, audit record or message.
- __#2324__ — core decides the owner of an add-on record and the filter for a list of them (#1823).
- __#2297__ — `./server.sh update all` updates the online ngdpbase checkouts PM2 runs, one at a time, by calling each one's own `./server.sh update`. It needs no configuration. It skips a checkout, with a one-line reason, when it is not online, is owned by another user, is detached, is on a branch other than `master`, has uncommitted files or files hidden from git status, is ahead of `origin/master`, or a git check cannot run (#2308, #2303). `--dry-run` prints the plan. See [docs/SERVER-MANAGEMENT.md](docs/SERVER-MANAGEMENT.md#updating-every-checkout-on-this-host).
- __#2298__ — signed-out writes are refused by a named list; `npm run lint:signed-out-writes` and `npm run inventory:routes` show every write route (#2314).
- __#2330__ — `ngdpbase.access.rule-combining-algorithm` is shown in the start-up log and above the policies in Admin → Configuration (#2332).

### Fixed

- The History and Source menu items no longer add `#` to the address (#2312).
- Compare Versions shows changes again, highlights them correctly, keeps From and To in order, keeps side-by-side panes level after uneven changes, says when nothing changed, and shows history comments (#2323, #2327, #2351, #2353).
- A signed-out save or delete gets the same answer whether or not the page exists (#2296).
- Recent Changes is no longer in the page Info menu (#2325).
- Page information no longer shows Last Accessed and reports each value from its source (#2306).
- Sign-in banners and "Confirm it is you" offer only what this account can add or use, and never a passkey where passkeys can't work (#2349, #2357).
- Every needs-attention and not-working item on the dashboard says what is wrong and one thing to do, in plain words (#2347, #2350, #2358), and links to a real settings row or says the fix is on the server (#2368).
- Row buttons on Add-ons, InterWiki, Organizations, Required Pages and Page History work for names that contain a quote, such as `O'Brien` (#2362).
- Admin → Audit Log shows details as text (#2361).
- Page Conflict links to the page that already has the title, and a new page with a taken title or slug links the other page (#2372, #2377).
- `URN:` is read like `urn:` when matching an owner id, and compiled policy conditions are kept until the configuration changes (#2369).
- `npm run docs` builds again (#2381).

### Changed

- Theme: the Fairways look is refreshed. The page fills the window, a repeated wordmark stays at most 18rem wide, header controls get a focus ring, and light, dark and system follow the usual switch. Other themes are unchanged (#2310, #2382).
- CI and tooling: the ffmpeg-static download is cached so a GitHub release outage does not fail a build (#2338). The agent kit is synced to v1.15.0-6-g5def115 (#2379). Dependency updates (#2335, #2336, #2337, #2386, #2387).
- Docs: the access-policy schema guide no longer advises the unenforced `conditions` array (#2346).

### Removed

- The Export screen and the saved-exports list: `GET /export`, `GET /exports`, `GET /download/:filename`, `DELETE /deleteExport/:filename`, with `ExportManager.getExports` and `deleteExport` (#2374).
- `POST /export/html/:page` and `POST /export/markdown/:page`, with `ExportManager.saveExport`, `exportPageToHtml` and `exportToMarkdown` (#2378, #2380).
- `priority` on access policies (#2330, #2332).

## [5.43.0] - 2026-11-07

### Upgrade notes

- __#2255__ — the `access:` frontmatter key is removed. Page writes are now decided by system-category policies, with conditions and deny-overrides (#2265). A site that relied on `access:` stamps must express them as policies in `ngdpbase.access.policies`. At boot, the startup log and Admin → needs attention list the categories that no policy lets anyone edit (the "Access policies need review" notice). See [docs/access-policies.md](docs/access-policies.md).
- __#2281__ — saving `ngdpbase.access.policies` in Admin → Configuration is now checked. A policy with a problem, or an action that is not a defined permission, is refused and nothing is written (#2281).
- __#2289__ — on save and delete, a signed-out JSON request now gets 401 instead of 403; a signed-out form goes to sign-in (#2292).

### Added

- __#2255__ — page writes are decided by the page's system-category and the policies, with conditions and deny-overrides, and `access:` frontmatter is removed (#2265). `PageManager` decides every page write (#1815, #2257).
- __#2261__ — attribute-based access in policies: condition operators and the condition tree (#2277), `authenticated` and `anyone` policy subjects (#2280), and subject attributes with `subject:aal` (#2286).
- __#2278__ — Admin → Configuration checks access policies when `ngdpbase.access.policies` is saved and when it loads (#2281).
- __#2245__ — `/my/vaults` lists pages by vault and shows whether each is encrypted (#2253).
- __#2246__ — boot warns about the legacy `ngdpbase.stores.<kind>.owner` and `encrypt` keys (#2254).

### Fixed

- __#2264__ — New Token on `/profile` follows the step-up reauth answer (#2264).
- __#2275__ — the audit record names a refused page save or create, with the `policyIds` that refused it (#2275).
- __#2288__, __#2289__ — a refusal names the allow whose condition was not met (`metadata.conditionNotMet`, ids only), and a signed-out page save or delete goes to sign-in, or gets 401 for JSON (#2292).
- __#2290__ — an ingest update keeps the page's creation time and has one `lastModified` source (#2291).
- __#2241__ — `./server.sh update` checks readiness over https on a TLS site (#2242).

### Changed

- Every `/admin` dashboard section card is full width (#2273), and `/profile` cards are full width with only Account Information open by default (#2274).
- Theme: card outlines are 2px at 3:1 contrast in every theme (#2266).
- Docs: planning for attribute-based access in config (#2261, #2262).

## [5.42.0] - 2026-11-02

### Added

- __#421__ — TOTP second factor. A user enrols an authenticator app on `/profile` (#2234), and is asked for its code at sign-in and at step-up (#2236).
- __#1523__ — remembered browsers. A remembered browser skips the second-factor prompt only where the user's role allows it (#2235), and the sign-in's audit record names the remembered browser it came from (#2239).
- __#1523__ — boot refuses to start when an enabled second factor has no provider registered for it (#2222).
- __#1541__ — every `/profile` card collapses under a header, as the `/admin` cards do (#2230).

### Fixed

- __#2223__ — an add-on can no longer register an auth provider under a core id or the `oidc:` prefix (#2229).
- __#2188__, __#2171__ — ICE: a file restored by re-import keeps its id, so links to it work again (#2213), and is reported as imported (#2225).
- `create-addon`: the generated publish workflow reads `npm pack --json` output from npm 11 and 12 (#2224).

### Changed

- CI: Dependabot patch and minor updates auto-merge once the required checks pass (#2231).
- CI: the required checks report on docs-only pull requests (#2218, #2219).
- The pre-push hook passes on any machine: a test whose tool is missing is skipped, with the reason (#2216, #2220).
- Dependencies: the root minor-and-patch group (#2232) and `DavidAnson/markdownlint-cli2-action` (#2233).
- Docs: request-response planning answers, round 3 (#2228).

## [5.41.1] - 2026-11-01

### Planned

- Future enhancements

## [5.41.0] - 2026-11-01

### Planned

- Future enhancements

## [5.40.0] - 2026-10-30

### Planned

- Future enhancements

## [5.39.0] - 2026-10-29

### Planned

- Future enhancements

## [5.38.0] - 2026-10-29

### Planned

- Future enhancements

## [5.37.0] - 2026-10-28

### Planned

- Future enhancements

## [5.36.0] - 2026-10-28

### Planned

- Future enhancements

## [5.35.0] - 2026-10-27

### Planned

- Future enhancements

## [5.34.0] - 2026-10-26

### Planned

- Future enhancements

## [5.33.0] - 2026-10-26

### Planned

- Future enhancements

## [5.32.0] - 2026-10-26

### Planned

- Future enhancements

## [5.31.0] - 2026-10-25

### Planned

- Future enhancements

## [5.30.1] - 2026-10-25

### Planned

- Future enhancements

## [5.30.0] - 2026-10-25

### Planned

- Future enhancements

## [5.29.1] - 2026-10-24

### Planned

- Future enhancements

## [5.29.0] - 2026-10-24

### Planned

- Future enhancements

## [5.28.0] - 2026-10-24

### Planned

- Future enhancements

## [5.27.0] - 2026-10-23

### Planned

- Future enhancements

## [5.26.0] - 2026-10-22

### Planned

- Future enhancements

## [5.25.0] - 2026-10-22

### Planned

- Future enhancements

## [5.24.0] - 2026-10-21

### Planned

- Future enhancements

## [5.23.0] - 2026-10-21

### Planned

- Future enhancements

## [5.22.0] - 2026-10-21

### Planned

- Future enhancements

## [5.21.0] - 2026-10-19

### Planned

- Future enhancements

## [5.20.0] - 2026-10-18

### Planned

- Future enhancements

## [5.19.0] - 2026-10-18

### Planned

- Future enhancements

## [5.18.0] - 2026-10-18

### Planned

- Future enhancements

## [5.17.0] - 2026-10-17

### Planned

- Future enhancements

## [5.16.0] - 2026-10-17

### Planned

- Future enhancements

## [5.15.0] - 2026-10-17

### Planned

- Future enhancements

## [5.14.0] - 2026-10-17

### Planned

- Future enhancements

## [5.13.4] - 2026-10-17

### Planned

- Future enhancements

## [5.13.3] - 2026-10-16

### Planned

- Future enhancements

## [5.13.2] - 2026-10-16

### Planned

- Future enhancements

## [5.13.1] - 2026-10-16

### Planned

- Future enhancements

## [5.13.0] - 2026-10-16

### Planned

- Future enhancements

## [5.12.0] - 2026-10-16

### Planned

- Future enhancements

## [5.11.0] - 2026-10-16

### Planned

- Future enhancements

## [5.10.0] - 2026-10-15

### Planned

- Future enhancements

## [5.9.0] - 2026-10-14

### Planned

- Future enhancements

## [5.8.0] - 2026-10-14

### Planned

- Future enhancements

## [5.7.0] - 2026-10-14

### Planned

- Future enhancements

## [5.6.0] - 2026-10-14

### Planned

- Future enhancements

## [5.5.0] - 2026-10-12

### Planned

- Future enhancements

## [5.4.1] - 2026-10-12

### Planned

- Future enhancements

## [5.4.0] - 2026-10-12

### Planned

- Future enhancements

## [5.3.0] - 2026-10-11

### Planned

- Future enhancements

## [5.2.4] - 2026-10-11

### Planned

- Future enhancements

## [5.2.3] - 2026-10-11

### Planned

- Future enhancements

## [5.2.2] - 2026-10-11

### Planned

- Future enhancements

## [5.2.1] - 2026-10-10

### Planned

- Future enhancements

## [5.2.0] - 2026-10-09

### Planned

- Future enhancements

## [5.1.1] - 2026-10-09

### Planned

- Future enhancements

## [5.1.0] - 2026-10-09

### Planned

- Future enhancements

## [5.0.0] - 2026-10-08

### ⚠️ Upgrade required — set PUID and PGID first

The server now refuses to start unless `PUID` and `PGID` are set, and it never runs as root ([#1693](https://github.com/jwilleke/ngdpbase/issues/1693)). Before upgrading, add the run-as user to every install:

- __Bare metal:__ in `.env`, your own ids — `PUID=$(id -u)` and `PGID=$(id -g)` (Linux typically `1000`/`1000`, macOS `501`/`20`).
- __Docker Compose:__ in `docker/.env` — `PUID=1000` and `PGID=1000` (the standard default), or your own ids. `docker-compose.yml` passes them in; the container starts as root, gives the data folder to that user, and switches to it.
- __Kubernetes:__ `PUID` / `PGID` in the env ConfigMap, or `runAsUser` / `runAsGroup` with the same ids.
- __NFS that maps every file to one owner__ (e.g. `977:988`): that owner's ids, set in the container's environment rather than the volume's `.env`.

The full rule, where to set the values on each platform, and what happens when they do not match: [Run-as user (PUID/PGID)](docs/guides/bootstrap-developer-guide.md#run-as-user-puidpgid).

### Fixed

- The container image runs as any non-root UID:GID. Nothing is written under the application folder at runtime: the page-history provider no longer creates `required-pages/versions` ([#1693](https://github.com/jwilleke/ngdpbase/issues/1693), [#1687](https://github.com/jwilleke/ngdpbase/issues/1687))
- CI starts the image as `977:988` with the versioning page provider, both from root via `PUID`/`PGID` and directly with `--user`, and requires a refusal without them

## [4.24.0] - 2026-10-08

### Planned

- Future enhancements

## [4.23.0] - 2026-10-08

### Planned

- Future enhancements

## [4.22.0] - 2026-10-06

### Planned

- Future enhancements

## [4.21.2] - 2026-10-01

### Planned

- Future enhancements

## [4.21.1] - 2026-10-01

### Planned

- Future enhancements

## [4.21.0] - 2026-09-27

### Planned

- Future enhancements

## [4.20.0] - 2026-09-21

### Planned

- Future enhancements

## [4.19.0] - 2026-09-20

### Planned

- Future enhancements

## [4.18.0] - 2026-09-18

### Planned

- Future enhancements

## [4.17.1] - 2026-09-17

### Planned

- Future enhancements

## [4.17.0] - 2026-09-17

### Planned

- Future enhancements

## [4.16.6] - 2026-09-16

### Planned

- Future enhancements

## [4.16.5] - 2026-09-06

### Planned

- Future enhancements

## [4.16.4] - 2026-09-06

### Planned

- Future enhancements

## [4.16.3] - 2026-09-05

### Planned

- Future enhancements

## [4.16.2] - 2026-09-05

### Planned

- Future enhancements

## [4.16.1] - 2026-09-05

### Planned

- Future enhancements

## [4.16.0] - 2026-09-05

### Planned

- Future enhancements

## [4.15.0] - 2026-09-05

### Planned

- Future enhancements

## [4.14.1] - 2026-09-05

### Planned

- Future enhancements

## [4.14.0] - 2026-09-05

### Planned

- Future enhancements

## [4.13.0] - 2026-09-03

### Planned

- Future enhancements

## [4.12.2] - 2026-09-01

### Planned

- Future enhancements

## [4.12.1] - 2026-08-31

### Planned

- Future enhancements

## [4.12.0] - 2026-08-31

### Planned

- Future enhancements

## [4.11.1] - 2026-08-16

### Planned

- Future enhancements

## [4.11.0] - 2026-08-16

### Planned

- Future enhancements

## [4.10.0] - 2026-08-16

### Planned

- Future enhancements

## [4.9.1] - 2026-08-15

### Planned

- Future enhancements

## [4.9.0] - 2026-08-15

### Planned

- Future enhancements

## [4.8.9] - 2026-08-14

### Planned

- Future enhancements

## [4.8.8] - 2026-08-14

### Planned

- Future enhancements

## [4.8.7] - 2026-08-11

### Planned

- Future enhancements

## [4.8.6] - 2026-08-10

### Planned

- Future enhancements

## [4.8.5] - 2026-08-10

### Planned

- Future enhancements

## [4.8.4] - 2026-08-10

### Planned

- Future enhancements

## [4.8.3] - 2026-08-09

### Planned

- Future enhancements

## [4.8.2] - 2026-08-09

### Planned

- Future enhancements

## [4.8.1] - 2026-08-09

### Planned

- Future enhancements

## [4.8.0] - 2026-08-09

### Planned

- Future enhancements

## [4.7.0] - 2026-08-08

### Planned

- Future enhancements

## [4.6.2] - 2026-08-08

### Planned

- Future enhancements

## [4.6.1] - 2026-08-08

### Planned

- Future enhancements

## [4.6.0] - 2026-08-08

### Planned

- Future enhancements

## [4.5.2] - 2026-08-07

### Planned

- Future enhancements

## [4.5.1] - 2026-08-06

### Planned

- Future enhancements

## [4.5.0] - 2026-08-06

### Planned

- Future enhancements

## [4.4.0] - 2026-08-05

### Planned

- Future enhancements

## [4.3.0] - 2026-08-04

### Planned

- Future enhancements

## [4.2.0] - 2026-07-28

### Planned

- Future enhancements

## [4.1.0] - 2026-07-28

### Added

- __#999__ — attachment metadata editing. `PATCH /attachments/api/:attachmentId` accepts the same `AssetMetadataPatch` body as the media route (`title` / `description` / `keywords` / `dateTimeOriginal`), under the same `asset-edit` permission, with the same contract: __a field absent means keep, an explicit `null` means clear.__ Body parsing is now shared between the two routes so they cannot drift on that.

  __Attachment edits are stored beside the file, not written into it__ — unlike media items, which write through to embedded EXIF/IPTC/XMP. Attachment IDs are content hashes (`<sha256>.<ext>` is the stored filename), so an embedded write would rewrite the bytes and the id would stop naming them, silently invalidating dedup and any integrity check. Re-keying on edit was the alternative and was rejected: the id *is* the URL, so every existing `[{ATTACH}]` reference would break.

  The practical consequence: after an edit, an attachment's ngdpbase metadata and its embedded metadata diverge, and a __download carries the file's original values__. If embedded fidelity matters for a given file, it belongs in the media library, which is not content-addressed and does write through.

### Changed

- `docs/platform/deployment/addon-packaged.md` now recommends the __two-stage build__ for packaged addons — install the addon in a plain `node:alpine` stage, then `COPY --from=… /app/node_modules/. ./node_modules/` into the ngdpbase runtime stage. The image you deploy ends up with no npm at all, so the v3.70.3 removal holds end to end rather than only for ngdpbase's own image. The `-devtools` tag remains available as an escape hatch for builds that must run npm in the ngdpbase layer itself, but is no longer the recommendation: a derived image built from it inherits npm and ships its vendored CVEs.

## [4.0.1] - 2026-07-27

### Fixed

- __#1003__ — `system-category` changes in an addon source now reach already-seeded pages. `evaluateSeededAddonPage` compares page *bodies*, so a category-only source edit never marked a page `outdated` and the reseed path never ran — categories set at first seed were frozen permanently. Adds a drift check independent of the body hash and of `reseed`, with a new `addon-source-category` marker (the category analogue of `addon-source-hash`) that makes the correction one-time-per-drift: once the addon's value has been applied, an operator who re-categorizes the page keeps their choice until the addon's own value changes again.
- __#1003__ — the #971 `access` backfill resolved a page's category from the stale live value before the addon source's current one, while the reseed path resolved the same field source-first. Now source-first in both.

  __Operators upgrading with addon pages whose category was corrected upstream:__ the two bugs compounded, so pages that should be instance-owned (`system-category: general`) may carry an `access: { edit: ['admin'] }` stamp derived from their stale category. This release clears such a stamp on next boot, but only when all of: the category actually drifted, the corrected category warrants no stamp, the addon source declares no `access` of its own, and the live value is byte-identical to what the stale category would have produced. An `access` value you set yourself is preserved — with one caveat worth knowing: a value you set that happens to equal `{ edit: ['admin'] }` exactly, on a page whose category also drifted, is indistinguishable from the machine's output and will be cleared.

### Changed

- `docs/planning/addons.md` §9 — the Legal purpose (the `attribution` page) is settled as `system-category: documentation`. §9 now has no open items.

## [4.0.0] - 2026-07-27

### ⚠️ BREAKING — the published Docker image no longer has npm

`ghcr.io/jwilleke/ngdpbase:X.Y.Z` cannot be built `FROM` any more. npm was removed from the runtime image in v3.70.3 (#956) so the deployed artifact stops carrying npm's vendored CVEs, and that stands — but it also broke the __packaged-addon deployment model__, where a derived image runs `npm install <addon>` on top of the base image.

__Migration:__ derived builds change one line, to the new build-capable variant.

```diff
-FROM ghcr.io/jwilleke/ngdpbase:4.0.0
+FROM ghcr.io/jwilleke/ngdpbase:4.0.0-devtools
 RUN npm install @scope/my-addon@1.2.3
```

| Tag | npm | Use for |
|---|---|---|
| `:X.Y.Z` | no | __deploying__ — unchanged, still npm-free |
| `:X.Y.Z-devtools` | yes | __building FROM__ — derived images that install an addon |

An image built `FROM …-devtools` inherits npm; drop it again in your final stage if that matters for your scan posture. See `docs/platform/deployment/addon-packaged.md`.

__Why this is a major and v3.70.3 should have been one too.__ Removing a documented capability from a published artifact is a breaking change to a public interface. Shipping it as a *patch* is what caused the outage: Renovate's auto-merge policy keys on bump type, so a patch base-image bump read as "safe, no review" and merged itself downstream, surfacing as a red release build (#1001). Deployments that only consume the runtime image are unaffected and can upgrade normally.

### Fixed

- __#1001__ — `devtools` image variant restoring the derived-build path. Both build targets are now pinned explicitly; without that an untargeted build takes the Dockerfile's last stage and would have silently published the npm-carrying image as `:latest`. Adds assertions that the runtime image has *no* npm and that the devtools image can actually be built `FROM`.
- __#1000__ — showdown ReDoS guard (CVE-2024-1899) now applied at *every* `makeHtml()` call site. #599 guarded only the primary render path; the parser-disabled fallback, the no-parser fallback, and the footnote extension's own `Converter` instance still passed raw text, and `POST /api/preview` reaches them with an arbitrary request body. Adds a structural test that fails on any unguarded call site. No upstream patch exists for the CVE.

### Added

- __#989__ — `FeedManager` per-source record shaping: `dedupeBy` (keep the newest record per group key), `maxAgeHours` (discard stale records, applied after grouping so it means "not reissued"), and `dedupeDateField`. Adapter-agnostic. Also fixes `linkPattern` / `maxItems` / `delimiter` never reaching adapters through config parsing, which made `xml-index` sources unconfigurable.

## [3.71.0] - 2026-07-27

### Planned

- Future enhancements

## [3.70.3] - 2026-07-27

### Planned

- Future enhancements

## [3.70.2] - 2026-07-27

### Planned

- Future enhancements

## [3.70.1] - 2026-07-27

### Planned

- Future enhancements

## [3.70.0] - 2026-07-26

### Planned

- Future enhancements

## [3.69.0] - 2026-07-26

### Planned

- Future enhancements

## [3.68.3] - 2026-07-26

### Planned

- Future enhancements

## [3.68.2] - 2026-07-26

### Planned

- Future enhancements

## [3.68.1] - 2026-07-26

### Planned

- Future enhancements

## [3.68.0] - 2026-07-25

### Planned

- Future enhancements

## [3.67.1] - 2026-07-25

### Planned

- Future enhancements

## [3.67.0] - 2026-07-24

### Added

- `[DataFeed]` plugin: `exclude='column~pattern'` (#159) — drops any record whose column matches a case-insensitive regex, matching the existing `badge=`/`link=` declarative-param style. Motivated by geohazardwatch#159 (dropping VAAC bulletins re-published inside a general news feed).
- `[DataFeed]` plugin: `format='map'` (#162) — renders any feed source as a Leaflet map instead of only table/list. Vendors Leaflet into the `feeds` addon's own `public/` (served at `/addons/feeds/vendor/leaflet/`, same convention as `calendar`/`journal`/`forms`) so map rendering works for any consumer with zero per-consumer setup. `lat`/`lon` select coordinate columns, `sizeBy` linearly scales marker radius from a numeric column. Motivated by geohazardwatch#162 (wildfire map) — a generic capability rather than a bespoke plugin.

## [3.66.0] - 2026-07-24

### Planned

- Future enhancements

## [3.65.0] - 2026-07-24

### Added

- Canonical addon identity (#927/#928): `package.json` `ngdpbase.slug` is now the single authoritative addon identity, resolved the same import-free way in every layer (`AddonsManager` discovery/`isEnabled`/dedup, and `ConfigurationManager`'s boot-time validator) via a shared `resolveAddonSlug()`. Fixes the drift class behind #672, #924/#925, and the slug half of #926 — `module.name` is now a display label validated against the declared slug at load time, not the source of identity.

## [3.64.0] - 2026-07-24

### Planned

- Future enhancements

## [3.63.0] - 2026-07-23

### Planned

- Future enhancements

## [3.62.1] - 2026-07-23

### Planned

- Future enhancements

## [3.62.0] - 2026-07-23

### Planned

- Future enhancements

## [3.61.1] - 2026-07-23

### Planned

- Future enhancements

## [3.61.0] - 2026-07-22

### Planned

- Future enhancements

## [3.60.0] - 2026-07-22

### Planned

- Future enhancements

## [3.59.0] - 2026-07-22

### Planned

- Future enhancements

## [3.58.0] - 2026-07-22

### Planned

- Future enhancements

## [3.57.0] - 2026-07-22

### Planned

- Future enhancements

## [3.56.0] - 2026-07-21

### Planned

- Future enhancements

## [3.55.0] - 2026-07-21

### Planned

- Future enhancements

## [3.54.0] - 2026-07-20

### Planned

- Future enhancements

## [3.53.0] - 2026-07-20

### Planned

- Future enhancements

## [3.52.0] - 2026-07-20

### Planned

- Future enhancements

## [3.51.0] - 2026-07-17

### Planned

- Future enhancements

## [3.50.0] - 2026-07-16

### Planned

- Future enhancements

## [3.49.1] - 2026-07-16

### Planned

- Future enhancements

## [3.49.0] - 2026-06-08

### Planned

- Future enhancements

## [3.48.1] - 2026-06-03

### Planned

- Future enhancements

## [3.48.0] - 2026-06-02

### Planned

- Future enhancements

## [3.47.1] - 2026-06-02

### Planned

- Future enhancements

## [3.47.0] - 2026-06-01

### Planned

- Future enhancements

## [3.46.1] - 2026-06-01

### Planned

- Future enhancements

## [3.46.0] - 2026-05-30

### Planned

- Future enhancements

## [3.45.0] - 2026-05-28

### Planned

- Future enhancements

## [3.44.9] - 2026-05-28

### Planned

- Future enhancements

## [3.44.8] - 2026-05-28

### Planned

- Future enhancements

## [3.44.7] - 2026-05-28

### Planned

- Future enhancements

## [3.44.6] - 2026-05-28

### Planned

- Future enhancements

## [3.44.5] - 2026-05-28

### Planned

- Future enhancements

## [3.44.4] - 2026-05-28

### Planned

- Future enhancements

## [3.44.3] - 2026-05-28

### Planned

- Future enhancements

## [3.44.2] - 2026-05-28

### Planned

- Future enhancements

## [3.44.1] - 2026-05-27

### Planned

- Future enhancements

## [3.44.0] - 2026-05-27

### Planned

- Future enhancements

## [3.43.10] - 2026-05-27

### Planned

- Future enhancements

## [3.43.9] - 2026-05-26

### Planned

- Future enhancements

## [3.43.8] - 2026-05-26

### Planned

- Future enhancements

## [3.43.7] - 2026-05-26

### Planned

- Future enhancements

## [3.43.6] - 2026-05-26

### Planned

- Future enhancements

## [3.43.5] - 2026-05-26

### Planned

- Future enhancements

## [3.43.4] - 2026-05-26

### Planned

- Future enhancements

## [3.43.3] - 2026-05-26

### Planned

- Future enhancements

## [3.43.2] - 2026-05-26

### Planned

- Future enhancements

## [3.43.1] - 2026-05-26

### Planned

- Future enhancements

## [3.43.0] - 2026-05-26

### Planned

- Future enhancements

## [3.42.0] - 2026-05-25

### Planned

- Future enhancements

## [3.41.2] - 2026-05-25

### Planned

- Future enhancements

## [3.41.1] - 2026-05-25

### Planned

- Future enhancements

## [3.41.0] - 2026-05-24

### Planned

- Future enhancements

## [3.40.0] - 2026-05-24

### Planned

- Future enhancements

## [3.39.3] - 2026-05-23

### Planned

- Future enhancements

## [3.39.2] - 2026-05-23

### Planned

- Future enhancements

## [3.39.1] - 2026-05-23

### Planned

- Future enhancements

## [3.39.0] - 2026-05-23

### Planned

- Future enhancements

## [3.38.1] - 2026-05-23

### Planned

- Future enhancements

## [3.38.0] - 2026-05-22

### Planned

- Future enhancements

## [3.37.0] - 2026-05-22

### Planned

- Future enhancements

## [3.36.1] - 2026-05-22

### Planned

- Future enhancements

## [3.36.0] - 2026-05-22

### Planned

- Future enhancements

## [3.35.0] - 2026-05-22

### Planned

- Future enhancements

## [3.34.0] - 2026-05-22

### Planned

- Future enhancements

## [3.33.0] - 2026-05-22

### Planned

- Future enhancements

## [3.32.0] - 2026-05-21

### Planned

- Future enhancements

## [3.31.0] - 2026-05-21

### Planned

- Future enhancements

## [3.30.0] - 2026-05-21

### Planned

- Future enhancements

## [3.29.1] - 2026-05-21

### Planned

- Future enhancements

## [3.29.0] - 2026-05-21

### Planned

- Future enhancements

## [3.28.0] - 2026-05-21

### Planned

- Future enhancements

## [3.27.1] - 2026-05-21

### Planned

- Future enhancements

## [3.27.0] - 2026-05-20

### Planned

- Future enhancements

## [3.26.1] - 2026-05-20

### Planned

- Future enhancements

## [3.26.0] - 2026-05-20

### Planned

- Future enhancements

## [3.25.1] - 2026-05-20

### Planned

- Future enhancements

## [3.25.0] - 2026-05-19

### Planned

- Future enhancements

## [3.24.4] - 2026-05-19

### Planned

- Future enhancements

## [3.24.3] - 2026-05-19

### Planned

- Future enhancements

## [3.24.2] - 2026-05-19

### Planned

- Future enhancements

## [3.24.1] - 2026-05-19

### Planned

- Future enhancements

## [3.24.0] - 2026-05-19

### Planned

- Future enhancements

## [3.23.0] - 2026-05-19

### Planned

- Future enhancements

## [3.22.0] - 2026-05-19

### Planned

- Future enhancements

## [3.21.0] - 2026-05-18

### Planned

- Future enhancements

## [3.20.1] - 2026-05-18

### Planned

- Future enhancements

## [3.20.0] - 2026-05-18

### Planned

- Future enhancements

## [3.19.1] - 2026-05-18

### Planned

- Future enhancements

## [3.19.0] - 2026-05-17

### Planned

- Future enhancements

## [3.18.0] - 2026-05-17

### Planned

- Future enhancements

## [3.17.0] - 2026-05-17

### Planned

- Future enhancements

## [3.16.1] - 2026-05-16

### Planned

- Future enhancements

## [3.16.0] - 2026-05-16

### Planned

- Future enhancements

## [3.15.1] - 2026-05-16

### Planned

- Future enhancements

## [3.15.0] - 2026-05-16

### Planned

- Future enhancements

## [3.14.6] - 2026-05-15

### Planned

- Future enhancements

## [3.14.5] - 2026-05-14

### Planned

- Future enhancements

## [3.14.4] - 2026-05-14

### Planned

- Future enhancements

## [3.14.3] - 2026-05-14

### Planned

- Future enhancements

## [3.14.2] - 2026-05-14

### Planned

- Future enhancements

## [3.14.1] - 2026-05-13

### Planned

- Future enhancements

## [3.14.0] - 2026-05-12

### Planned

- Future enhancements

## [3.13.3] - 2026-05-12

### Fixed

- __Authenticated user dropdown no longer visually transparent__ (#687). The `.dropdown-menu` rule in `public/css/style.css` set `background-color: var(--card-bg)`, which resolves to `var(--bs-body-bg)` — exactly the same color as the page body the dropdown sits over. With no shadow and a thin border, the dropdown looked like part of the page rather than a floating menu, creating confusion about clickable items "behind" it. Added explicit `border: 1px solid var(--border-color)` and a Bootstrap-standard `box-shadow: 0 0.5rem 1rem rgba(0,0,0,0.15)` so the dropdown is visually delineated regardless of theme. Background remains theme-driven via `var(--card-bg, #ffffff)` so light/dark themes still inherit the right base color; the shadow + border provide the contrast.

- __"Using FormPlugin" page no longer 404s — removed duplicate `required-pages/a4f9c2e1-…md` copy__ (#653). The forms addon's `addons/forms/pages/af15d030-…md` is the canonical "Using FormPlugin" doc; a stale duplicate had been left in `required-pages/` with a different UUID and divergent content, both claiming `title: Using FormPlugin`.
- The title collision broke link resolution from the Form Definition Reference page (which renders `[Using FormPlugin]` markup) — visitors clicking the link got "Not Found". Removing the `required-pages/` duplicate leaves the forms addon's version as the only source of truth for new installs.
- Migration for existing instances: the duplicate may still exist in operator data (was seeded from required-pages on first install). Delete with `rm "$SLOW_STORAGE/pages/a4f9c2e1-7b3d-4a85-9e6f-1c2d3b4a5e6f.md"` and restart.
- Follow-up worth a separate issue: `Form Definition Reference` (`bb03859d`) is also a forms-addon doc but still lives in `required-pages/` — should migrate to `addons/forms/pages/` so the whole forms doc set lives with the addon.

- __Profile pages now carry `description`, `badge`, and `author-lock` metadata on both create and rename__ (#661). `UserManager.createUserPage()` now writes `description: "{displayName}'s profile page"` and `badge: "Profile {displayName}"` alongside the pre-existing `author-lock: true`. The `/profile` rename path in `WikiRoutes.updateProfile` re-applies these three fields on the renamed page, so a profile page that was originally manually created (or had its metadata stripped) gets back-filled correctly when the user changes their `profilePage` setting. Two new tests in `UserManager.createUserPage.test.ts` cover the new fields.

- __Auto-created user profile pages now use `system-category: "general"` instead of the invalid `"User Pages"`__ (#662). `UserManager.createUserPage()` was hardcoding `'User Pages'` as the category when seeding a profile page for a new user. `"User Pages"` is not in the configured set of valid categories (`general`, `system`, `documentation`, `developer`, `addon`).
- Any subsequent save of that profile page through the `/edit` UI returned __HTTP 400__ with *"Invalid system-category: 'User Pages'. Valid categories are: addon, documentation, general, system"*. New profile pages now get `general`, which matches both the config's literal description ("General User pages") and the validator's silent-fallback default.
- Migration for existing instances: user pages already on disk still carry the legacy `'User Pages'` value. Either change the dropdown to `general` on next save, or one-liner across the storage dir: `find "$SLOW_STORAGE/pages" -name '*.md' -exec sed -i '' "s/^system-category: 'User Pages'$/system-category: 'general'/" {} +`

- __Test files no longer surface "Cannot find name 'describe'/'test'/'expect'" diagnostics in the IDE or in `tsc -b tsconfig.test.json`__ (#667). `tsconfig.test.json` already had `"types": ["vitest/globals", "node"]`, but the TypeScript language server doesn't route test files there without a project-references link.
- Fixed by adding `composite: true` to `tsconfig.test.json` and `references: [{ path: "./tsconfig.test.json" }]` to `tsconfig.json`. Composite mode requires declaration emit, sent to a new gitignored `.tsbuildtest/` directory (`emitDeclarationOnly: true` skips JS emit). Test config `include` also narrowed to test-file patterns only (was overlapping with the main project's `src/**/*.ts`).
- No runtime change; `npm run build` and `npm run typecheck` still behave identically. Verified: `npx vitest run src/utils/__tests__/pluginFormatters.test.ts` → 79/79 pass; `tsc -b tsconfig.test.json | grep "Cannot find name '(describe|test|expect|...)'"` → 0 matches.

### Planned

- Future enhancements

## [3.13.2] - 2026-05-11

### Fixed

- __Seeded `request-access` page now categorised as `system` (was `documentation`) and links to `/contact`__ for the contact path. The page is registration-closed UX scaffolding, not user-authored documentation, so `system` is the correct filter bucket for admin views (matches LeftMenu, Privacy Notice, Markdown Cheat Sheet). The body's `[Contact Us]` link previously resolved to `/view/Contact%20Us` (the seeded text page); it now uses JSPWiki's link-with-target syntax `[Contact Us|/contact]` so visitors who want access land on the form route. Updates the corresponding row in `docs/admin/Contact-Us.md` *Known limitations* — the composition gap with `ngdpbase.application.registration: false` is now closed at the seed level. New deployments inherit the fix; existing instances retain whatever copy lives on their persistent volume.

- __`POST /contact` returns HTTP 200 (not 400) on `EmailManager.sendTo` failure__ (#677). Mail-send failure is a server-side relay problem, not a client validation error — the response now matches the documented state matrix in `docs/admin/Contact-Us.md` and the Phase B (#670) UX-honesty intent: visitor sees the form re-rendered with "We could not send your message right now." and an HTTP 200, instead of a misleading 400 that suggested the visitor's input was at fault. `renderForm` in `src/routes/WikiRoutes.ts` `processContact` gains an optional `httpStatus` override (default still derives from `formError`); the mail-failed call site passes `200` explicitly. Two existing tests in `src/routes/__tests__/WikiRoutes.contact.test.ts` updated from `toBe(400)` → `toBe(200)` (one of them carried a comment that explicitly documented the buggy behaviour as deferred — the deferral ends with this fix).

---

## [3.13.1] - 2026-05-10

### Added

- __`assertConfiguredAddonsExist` startup invariant__ (#672, closes #672) — `ConfigurationManager.initialize()` now refuses to start if any `ngdpbase.addons.<id>.enabled = true` key references an `<id>` that has no matching addon directory in any configured `addons-path`. Mirrors `AddonsManager.scanAddonsDirectory()` discovery semantics (directory name + `index.js` or `index.ts` present), but without importing the modules — boot-time speed. Catches the silent-misconfig failure mode that caused the 2026-05-10 `geohazardwatch.com` outage (#671), where the deploy configmap had `ngdpbase.addons.ve-geology.enabled = true` but the on-disk addon was renamed to `geohazardwatch`.
- __Did-you-mean suggestions__ for typo-class misconfigs — Levenshtein-distance match (≤ 2) against discovered addon names. The error message reads:

  ```
  [ConfigurationManager] Refusing to start: 'ngdpbase.addons.<id>.enabled = true'
  references unknown addon(s): "calandar" (did you mean "calendar"?). Available
  addons in ["./addons"]: calendar, elasticsearch, forms, journal. Either rename
  the config key to match a discovered addon, or remove the enabled key. (#672)
  ```

  Rename-class misconfigs (e.g., `"ve-geology"` → `"geohazardwatch"`, edit distance > 2) won't get a "did you mean" hint, but the *Available addons* list still tells the operator the right new name.

- 13 new tests in `src/managers/__tests__/ConfigurationManager.test.ts` covering happy paths (empty config, single match, multiple addons-path entries, `enabled: false` ignored), failure paths (typo with suggestion, rename without suggestion, multiple bad keys, dotfile/`shared`/no-index excluded from discovery), and the error message structure.

### Notes

- This is the safety-net for #671's class of bug: addon-rename refactors that update the source repo's directory but leave a downstream config repo's `ngdpbase.addons.<old-id>.enabled` key stale. Prior to this invariant, AddonsManager silently treated such configs as "addon disabled" — a misconfigured pod would boot fine, register no addon plugins/managers, and only surface the failure when a page using the addon was rendered (often hours later, via a user complaint).
- Patch bump because behaviour changes only on already-broken configs (a startup failure replaces a silent-and-broken runtime). Operators with valid configs see no change.
- Same shape as the existing startup invariants: `assertBaseUrlConfigured` (#642), `assertContactPageNotLoop` (#658), `assertContactRecipientWellFormed` (#670 Phase D).
- See `jwilleke/geohazardwatch#35` for the complementary dev-time check (CONTRIBUTING.md checklist + optional CI rename-detector). The two issues attack the same failure class from different ends — dev-time checklist prevents the bad commit, runtime invariant catches it on next boot.

## [3.13.0] - 2026-05-10

### Added

- __Configurable anti-spam for `/contact`__ (#670 Phase E — closes #670) — the honeypot field and per-IP rate limit are now individually toggleable and tunable via four new config keys under `ngdpbase.mail.*`. Defaults preserve pre-3.13 behaviour (both on, 5 submissions / 15-minute window). The keys live under `mail.*` rather than `application.contact.*` because they're scoped to "mail-bearing public forms" — today only `/contact`, but future forms (re-enabled `/register`, magic-link request, password-reset, subscription) will read the same flags.
- __`ngdpbase.mail.honeypot.enabled`__ (boolean, default `true`) — when `false`, the hidden `_website` field is no longer silently rejected; bots that fill it succeed normally. Useful when an upstream WAF or anti-bot layer is doing the work and you don't need a second check.
- __`ngdpbase.mail.rate-limit.enabled`__ (boolean, default `true`) — when `false`, no submissions are 429'd; the rate-limiter counter is not consumed. Useful when a WAF / proxy upstream is throttling.
- __`ngdpbase.mail.rate-limit.max-submissions`__ (number, default `5`) — max submissions per IP per `window-minutes` window before the 429 trips.
- __`ngdpbase.mail.rate-limit.window-minutes`__ (number, default `15`) — rate-limit window length in minutes.
- __`SimpleRateLimiter.configure(opts)`__ — runtime reconfiguration without resetting in-flight bucket state. Existing per-IP counters keep accruing under the new options. Shrinking `windowMs` may cause in-flight buckets to be treated as expired on the next consume — desired semantics so operators tightening the limiter don't have to wait out the old window.
- 7 new integration tests in `src/routes/__tests__/WikiRoutes.contact.test.ts` covering both toggles (default-on / explicitly-off), max-submissions tuning (`max=2` vs `max=10`), and `Retry-After` reflecting `window-minutes`. 3 new unit tests in `src/utils/__tests__/SimpleRateLimiter.test.ts` for `configure()` (max update, windowMs shrink, state preservation).

### Changed

- `src/routes/WikiRoutes.ts` `processContact` — reads the four new keys at the top of the handler, calls `contactRateLimiter.configure(...)` so config changes take effect on the next POST without restart, and gates each defense on its `enabled` toggle.
- `_comment_application_contact` in `config/app-default-config.json` left as-is; new `_comment_mail_anti_spam` block above the `mail.honeypot.*` / `mail.rate-limit.*` keys explains the cross-form scope.
- `docs/admin/Contact-Us.md` *Security & abuse defenses* section gains a *Tuning* subsection with the four-key matrix and two worked examples (loosen for WAF-backed deploys, tighten for high-spam ones); *Known limitations* table flips Phase E from "Fix planned" to "Fixed in v3.13.0"; *Roadmap* tick. With Phase E shipped, all five phases of the original review are complete.

### Notes

- This is Phase E of #670 — the umbrella issue is now closed (all five phases shipped). Future mail-bearing public forms should read the same `ngdpbase.mail.{honeypot,rate-limit}.*` keys rather than introducing per-form duplicates.

## [3.12.1] - 2026-05-10

### Added

- __Recipient list validation at startup__ (#670 Phase D) — `ConfigurationManager.assertContactRecipientWellFormed` runs at boot and refuses to start if any segment of `ngdpbase.application.contact.recipient` is malformed. Splits on `,`, trims each segment, regex-checks the shape (`/^[^\s@]+@[^\s@]+\.[^\s@]+$/` — same pragmatic check the form uses), and throws a clear error identifying the malformed segment(s) and pointing operators at the inline-CSV / single-address / empty options. Empty / whitespace-only `recipient` is a no-op (resolves at request time from the admin list, as before).
- __New *Recipient patterns* section__ in `docs/admin/Contact-Us.md` documenting the three operator-facing patterns (single address / inline CSV / empty), including a decision matrix and a worked example of the startup error message. Both inline-CSV and distribution-list patterns are explicitly supported and explained.
- 10 new tests in `src/managers/__tests__/ConfigurationManager.test.ts` covering empty/whitespace recipients, single addresses, multi-address CSVs (with mixed spacing), various malformed shapes (no `@`, no TLD, garbage segment, trailing comma), and the error message's operator-facing copy.

### Changed

- `_comment_application_contact` in `config/app-default-config.json` extended to describe both recipient patterns and the new startup invariant.

### Notes

- This is Phase D of #670. Pre-3.12.1 operators with valid recipients see no change; pre-3.12.1 operators with a typo see a clear startup error rather than a runtime surprise on the next contact submission. Phase E (configurable anti-spam under `ngdpbase.mail.{honeypot,rate-limit}.*`) is the only remaining slice.

## [3.12.0] - 2026-05-10

### Added

- __Submission persistence for `/contact`__ (#670 Phase C) — every legitimate `POST /contact` submission is now appended to a JSONL audit log, regardless of whether mail delivery succeeds. Survives mail failure, captures attempts on misconfigured deploys, and gives operators a durable record. Honeypot- and rate-limit-rejected submissions are NOT persisted (they're already in the warn log and would inflate the audit file); validation errors are NOT persisted (visitor mistakes, not attempted communications).
- __`ContactSubmissionLog`__ (`src/utils/ContactSubmissionLog.ts`) — minimal append-only JSONL writer. Creates the parent directory if missing; failures to append are logged at error level but do NOT throw. Best-effort — persistence must not block the visitor-facing response. 6 unit tests in `src/utils/__tests__/ContactSubmissionLog.test.ts`.
- __`ngdpbase.application.contact.persist.enabled`__ (boolean, default `true`) — toggle for persistence. Set to `false` to disable the audit log entirely (e.g., privacy concerns).
- __`ngdpbase.application.contact.persist.path`__ (string, default `""`) — override the log file path. Empty defaults to `{instanceDataFolder}/contact-submissions.log` (resolves under `FAST_STORAGE` / `INSTANCE_DATA_FOLDER` / `./data`). Set to an absolute path to send the log to a mounted log volume off the data tree.
- __Audit entry shape__ — one JSON object per line:

  ```json
  {
    "ts": "2026-05-10T12:34:56.789Z",
    "ip": "198.51.100.7",
    "userAgent": "Mozilla/...",
    "referer": "/view/contact-us",
    "name": "Alice",
    "email": "alice@example.com",
    "subject": "Hello",
    "message": "...",
    "recipient": "ops@example.com",
    "mailResult": "sent"
  }
  ```

- __Four `mailResult` values__ — `"sent"` (sendTo succeeded), `"mail-failed"` (sendTo threw), `"mail-disabled"` (EmailManager unregistered or `mail.enabled=false`), `"no-recipient"` (resolver returned null). The recipient address is only present in the log file — never rendered to clients.
- 9 new integration tests in `src/routes/__tests__/WikiRoutes.contact.test.ts` covering each `mailResult` path, the no-persist-on-honeypot/rate-limit/validation invariants, the `persist.enabled=false` opt-out, and the recipient-in-log-but-not-in-response invariant.

### Changed

- `src/routes/WikiRoutes.ts` `processContact` — added an inline `persistSubmission(mailResult, recipient)` closure called from each branch that represents a legitimate submission attempt.
- `_comment_application_contact` in `config/app-default-config.json` extended to describe the two new `persist.*` keys.
- `docs/admin/Contact-Us.md` updated: new *Submission persistence* section; *Known limitations* table flips Phase C from "Fix planned" to "Fixed in v3.12.0"; Phase C ticked in *Roadmap*.

### Notes

- This is Phase C of #670. No log rotation in v1 — operators who expect significant volume should rotate externally (logrotate, etc.). Phase D (recipient list validation) and Phase E (configurable anti-spam) remain.

## [3.11.5] - 2026-05-10

### Fixed

- __Mail-disabled UX honesty__ (#670 Phase B) — the `/contact` form no longer renders or accepts submissions when mail is unavailable. Closes a silent-fail bug where misconfigured production deploys returned "Message sent" to visitors while the server log warned no mail was sent. Both `GET /contact` and `POST /contact` now check `EmailManager` early:
  - `EmailManager` is not registered → render `state: 'not-configured'` and log at __error__ level (was: GET rendered the form anyway; POST rendered not-configured but only after validation).
  - `ngdpbase.mail.enabled = false` → render `state: 'not-configured'` and log at __error__ level (was: GET rendered the form; POST proceeded to call `sendTo` with a `console`-provider warning, then rendered "Message sent").
  - Recipient null (existing behaviour, unchanged) → render `state: 'not-configured'`.
- POST `/contact` short-circuits the mail check __before__ field validation, so a misconfigured deploy returns the not-configured view immediately rather than after the visitor's input is parsed and validated. The post-validation `mailReady` invariant guard is kept as defense-in-depth — it should never fire under the new flow.

### Changed

- `views/contact.ejs` admin hint on the not-configured view extended to mention the `ngdpbase.mail.enabled: true` requirement alongside the existing recipient guidance, and points at `docs/admin/email-setup.md`.
- `docs/admin/Contact-Us.md` updated: state-matrix tables now reflect the mail-disabled branch; *Mail dependency* section rewritten to describe the new behaviour; Phase B ticked in *Roadmap*.

### Notes

- This is Phase B of #670. Phases C–E remain (submission persistence, recipient list validation, configurable anti-spam).

## [3.11.4] - 2026-05-10

### Added

- __Footer link to `/contact`__ (#670 Phase A) — every page now renders a "Contact" link in the footer when the contact feature is fully available, i.e. `ngdpbase.application.contact.enabled = true` AND `ngdpbase.mail.enabled = true` AND a recipient resolves (explicit `contact.recipient` or first admin user with a non-sentinel email). When any of those is false, the link is suppressed — no advertised path that leads to a misconfigured form.
- __`ngdpbase.application.contact.footer.enabled`__ config key (default `true`). Lets operators keep `/contact` reachable without advertising it in the footer (e.g., during a soft launch).
- __`contactAvailable` and `contactFooterEnabled`__ plumbed through `WikiRoutes.getCommonTemplateData` so the footer view and any future header/menu chrome read the same single-source-of-truth boolean. The recipient resolver is only called when both `contact.enabled` and `mail.enabled` are true (short-circuit), so dormant deploys pay no per-render cost.
- New section in `docs/admin/Contact-Us.md` documenting the footer link, the `contactAvailable` derivation, and the new config key.

### Changed

- `views/footer.ejs` gains a `contactAvailable && contactFooterEnabled`-gated block rendering `<a href="/contact"><i class="fas fa-envelope"></i> Contact</a>`.
- `_comment_application_contact` in `config/app-default-config.json` extended to describe the new `footer.enabled` key.

### Notes

- This is Phase A of #670. Phase B (mail-disabled UX honesty), Phase C (submission persistence to JSONL), Phase D (recipient list validation), and Phase E (configurable anti-spam under `ngdpbase.mail.{honeypot,rate-limit}.*`) ship in subsequent patches/minor.

## [3.11.3] - 2026-05-09

## [3.11.2] - 2026-05-08

### Fixed

- __`npm run version:*` shortcuts__ (#659) — pointed `version:show` /
  `version:patch` / `version:minor` / `version:major` / `version:help`
  in `package.json` at the working `src/utils/version.ts` (canonical per
  `AGENTS.md`) instead of the duplicate `scripts/version.ts`, which used
  CJS-style `__dirname` and crashed under ESM (`"type": "module"`) with
  `ReferenceError: __dirname is not defined in ES module scope`.
- Deleted `scripts/version.ts` so there is one and only one version
  script: `src/utils/version.ts`. AGENTS.md unchanged — already pointed
  at the canonical location. Workaround `npx tsx src/utils/version.ts
  <bump>` is no longer needed; the npm shortcuts work directly.

## [3.11.1] - 2026-05-08

### Added

- __`POST /contact`__ handler (#658 iteration 3 — closes #658) — wires up
  the form preview shipped in 3.11.0. Pipeline:
  - kill switch check (`contact.enabled = false` → 404)
  - operator-redirect check (`contact.page` set → 405)
  - per-IP rate limit (5 submissions / 15-minute rolling window) → 429
  - honeypot (`_website` field; bots fill, humans don't) → 200 silent
    success without sending mail
  - input validation (name 1-100, email 1-254 + format, optional subject
    ≤200, message 1-5000) — re-renders form with error on failure (HTTP 400)
  - recipient resolution via `UserManager.getContactRecipient` — null →
    render not-configured branch (no mail, no leak)
  - mail send via existing `EmailManager.sendTo()` → 200 with success view
- __`SimpleRateLimiter`__ (`src/utils/SimpleRateLimiter.ts`) — minimal
  in-memory per-key rate limiter, ~80 lines. Module-scope per pod;
  distributed deployments get per-replica counters, not a shared budget.
  Documented in `docker/HEADLESS-DEPLOYMENT-NOTES.md` §9 with guidance to
  run a real WAF / proxy upstream for cross-replica protection.
  7 unit tests in `src/utils/__tests__/SimpleRateLimiter.test.ts`.
- __`views/contact.ejs`__ updated — submit button enabled, "iteration 3
  coming" banner removed, real `<form action="/contact" method="POST">`
  with required fields, honeypot input, value-preserving form re-render
  on validation error, success view ("Message sent — we typically respond
  within a few days") for `state: 'submitted'`.
- 14 new POST tests in `src/routes/__tests__/WikiRoutes.contact.test.ts`
  covering kill switch, redirect, happy path, default-subject fallback,
  honeypot silent success, all validation paths, dormant recipient,
  EmailManager failure, rate limit (429 + Retry-After), and the
  "recipient never appears in response body" invariant.
- `docker/HEADLESS-DEPLOYMENT-NOTES.md` §9 — operator guide for
  activating the contact feature: set admin email off the install-default
  sentinel OR set `contact.recipient` explicitly; configure
  `ngdpbase.mail.*` for actual delivery; `contact.page` override path.

### Known limitation

- POST `/contact` does __not__ validate CSRF tokens. The codebase has no
  app-wide CSRF middleware (`csurf` is in `package.json` but never
  imported); existing POST routes (`/register`, `/admin/*`) also skip
  the check. Adding it only for `/contact` would be inconsistent. The
  honeypot + rate limit + recipient sentinel cover the realistic abuse
  cases for this unauthenticated form. The CSRF gap is tracked as #663
  and affects all POST routes equally.

## [3.11.0] - 2026-05-08

### Added

- __`GET /contact`__ route (#658 iteration 2) — built-in contact endpoint with
  a four-state behavior matrix:
  - `contact.enabled = false` → 404 (kill switch)
  - `contact.page = "<slug>"` → 302 → `/view/<slug>` (operator-owned override)
  - `contact.page = ""` + recipient resolved → render form preview view
  - `contact.page = ""` + no routable admin email → render
    "Contact form is not configured" view
- Three new config keys, all under `ngdpbase.application.contact.*`:
  - __`ngdpbase.application.contact.enabled`__ (boolean, default `true`) —
    kill switch.
  - __`ngdpbase.application.contact.page`__ (string, default `""`) — slug to
    redirect `/contact` to instead of rendering the built-in form. Cannot
    equal `"contact"` — a redirect loop, rejected at startup with a clear
    error message (`ConfigurationManager.assertContactPageNotLoop`).
  - __`ngdpbase.application.contact.recipient`__ (string, default `""`) —
    explicit recipient address (or list/alias). When empty, recipient is
    resolved at request time to the first user with the `admin` role whose
    email is non-empty AND not the install-default sentinel
    `admin@localhost`. The sentinel rule keeps the contact feature dormant
    on fresh installs that haven't set a real admin email yet, instead of
    mailing into a black hole. The resolved address is __never rendered to
    clients__ — server-side only.
- __`UserManager.getContactRecipient(override)`__ — recipient resolution
  helper (11 unit tests in
  `src/managers/__tests__/UserManager.getContactRecipient.test.ts`).
- __`views/contact.ejs`__ — branches on `state` (`form` | `not-configured`).
  In iteration 2 the form view shows the field layout with the submit button
  disabled and a banner ("Submission is not yet wired up — coming in #658
  iteration 3"). The actual POST handler, mail send, rate limit, honeypot,
  and CSRF wiring land in iteration 3.
- 9 route tests in `src/routes/__tests__/WikiRoutes.contact.test.ts` cover
  the full state matrix and the "recipient not rendered to client" invariant.
- 4 startup-invariant tests in `ConfigurationManager.test.ts` for the
  `contact.page === "contact"` loop guard (including whitespace-trim).

### Changed

- `ConfigurationManager.initialize()` now calls
  `assertContactPageNotLoop()` after `assertBaseUrlConfigured()` —
  refuses to start if `contact.page` is set to `"contact"`.

## [3.10.6] - 2026-05-08

### Added

- __`Contact Us`__ required page (slug `contact-us`, system-category
  `documentation`) — generic operator-overridable copy referencing the
  `[{$applicationname}]` placeholder. Closes the redlinked `[Contact Us]`
  link from the v3.10.4 `request-access` page so visitors who follow it
  reach a real destination instead of an unresolved page-link.
  Iteration 1 of #658 — the `/contact` route, config keys
  (`ngdpbase.application.contact.{enabled,page,recipient}`), recipient
  resolution, and form mechanism are deferred to iterations 2 and 3.

## [3.10.5] - 2026-05-08

### Fixed

- `views/header.ejs` — replaced two hardcoded `/wiki/<slug>` URLs with the
  canonical `/view/<slug>`:
  - Line 134 (added by #654, v3.10.3): the __Request access__ button rendered
    when `ngdpbase.application.registration: false`
  - Line 374 (added by #537): pinned-page links in the My Links sidebar
  Both were regressions against the #364 migration ("Renamed /wiki/ URL path
  to /view/ across all source, views, plugins, tests"). The legacy
  `/wiki/:page` route still 301-redirects to `/view/:page`
  (`WikiRoutes.ts:8566-8569`), so existing bookmarks and external links keep
  working. Per AGENTS.md ("Never Use the Word 'Wiki'") and the operator's
  documented preference, the canonical `/view/` path is the only one that
  should appear in newly-written or recently-added user-facing surface area.

## [3.10.4] - 2026-05-08

### Fixed

- Default `ngdpbase.application.registration.redirect-page` slug `request-access`
  pointed at no shipped page. Added `required-pages/<uuid>.md` (slug
  `request-access`, title "Request access") with generic operator-overridable
  copy referencing `[Contact Us]`. Existing installs pick up the new page on
  the next `./server.sh restart` — `VersioningFileProvider`'s boot scanner
  auto-loads required-pages whose UUID is not yet in the index. For ongoing
  required-page changes (modifications, title drift, UUID conflicts), admins
  can review and selectively sync via `/admin/required-pages` — the
  comparison UI shows per-page `new` / `modified` / `current` / `uuid-mismatch`
  status, supports force-sync, reconciliation, and addon-page diffing, and
  skips pages with `user-modified: true` so operator edits are preserved.
  Operators that already shipped their own page titled "Request access" keep
  theirs: the boot scanner skips on title collision
  (`VersioningFileProvider.ts:480`). Fixes #657 (introduced by #654 in 3.10.3).

## [3.10.3] - 2026-05-08

### Added

- __`ngdpbase.application.registration`__ (boolean, default `true`) — operator
  switch to disable self-registration. When `false`:
  - `GET /register` and `POST /register` return HTTP 404
  - The header's "Register" button is replaced by a "Request access" link
    pointing at the wiki page named by
    `ngdpbase.application.registration.redirect-page` (default
    slug: `request-access`). Operators control that page's content via the
    wiki UI — drop in a `[{Form …}]` plugin invocation, contact text, etc.
  - OIDC auto-provisioning of brand-new users (`GoogleOIDCProvider`) is
    rejected — the existing `ngdpbase.auth.google-oidc.auto-provision` key
    is overridden when application-level registration is off
  - Login for existing users (password / magic-link / OIDC) is unaffected
  - Admin-driven user creation via `POST /admin/users` is unaffected — gated
    by the `user-create` permission, not this flag
- __`ngdpbase.application.registration.redirect-page`__ (string, default
  `"request-access"`) — wiki slug the header button links to when
  registration is disabled.

### Changed

- `getCommonTemplateData()` now exposes `allowRegistration` (boolean) and
  `registrationRedirectPage` (string) to all views; `views/header.ejs`
  branches on the former to choose between Register and Request access.

## [3.10.2] - 2026-05-07

## [3.10.1] - 2026-05-07

## [3.10.0] - 2026-05-07

### Changed

- __#642__ Iteration 3 (final): magic-link auth now derives its verify-link host from `ConfigurationManager.getBaseURL()` at runtime instead of reading a separate config key. New `ConfigurationManager.isBaseUrlExplicit()` accessor. `AuthManager.initialize()` refuses to register the magic-link provider unless `ngdpbase.application.base-url` is explicitly configured (via custom config or `NGDPBASE_BASE_URL`) — magic-link tokens are credentials embedded in URLs, so emitting them pointing at the unconfigured localhost default would leak credentials. `WikiRoutes` magic-link initiate handler simplified — no longer computes its own baseUrl. `AuthInitiateContext.baseUrl` field removed (no longer used).

### Removed

- `ngdpbase.auth.magic-link.base-url` config key (#642) — magic-link host is now derived from the canonical `ngdpbase.application.base-url` at runtime. __No migration shim__ for this key — operators that previously set it can simply remove it; the canonical key is the single source of truth.
- `MagicLinkConfig.baseUrl` field (#642) — the provider reads it from the engine at runtime.
- `AuthInitiateContext.baseUrl` field (#642) — providers derive base URL from config, callers don't pass it in.

This closes #642. All three iterations shipped: canonical key + migration shim (3.9.2), startup invariant + delete example file (3.9.3), magic-link cleanup + security check (3.10.0).

## [3.9.3] - 2026-05-07

### Changed

- __#642__ Iteration 2: hardening. Added startup invariant in `ConfigurationManager` that refuses to start when `.install-complete` exists but `ngdpbase.application.base-url` is not explicitly set in custom config or via `NGDPBASE_BASE_URL`. Deleted `config/app-custom-config.example` and removed the `copyExampleConfigs()` install path that consumed it — install now writes the custom config from the form data alone. Dockerfile no longer copies the template; headless install docs updated to note operators must provide their own config or env-var overrides.

### Removed

- `config/app-custom-config.example` (#642) — was the source of the camelCase key spread; superseded by the install form, k8s ConfigMaps, and env-var overrides.
- `InstallService.copyExampleConfigs()` (#642) — no longer needed.
- `HeadlessInstallResult.steps.configsCopied` field (#642) — always 0 now that example copying is gone.

## [3.9.2] - 2026-05-07

### Changed

- __#642__ Iteration 1: unified `ngdpbase.base-url` and `ngdpbase.baseURL` onto canonical `ngdpbase.application.base-url`. Migration shim in `ConfigurationManager` copies legacy keys into the canonical one at load time with a deprecation warning. Forms addon, k8s configmap, Dockerfile comment, and docs all updated.

## [3.9.1] - 2026-05-07

### Added

- __#620__ Identity-cache hit/miss telemetry. New OpenTelemetry counter `${prefix}_cache_lookups_total` with attributes `{manager, cache, result}` covers all seven cache lookup points in `RoleManager`, `PersonManager`, and `OrganizationManager`. No-op when telemetry is disabled. 8 new tests in `identityCaches.test.ts`.

## [3.9.0] - 2026-05-04

## [3.8.0] - 2026-05-03

## [3.7.0] - 2026-05-03

## [3.6.0] - 2026-05-02

## [3.5.4] - 2026-05-02

## [3.5.3] - 2026-05-02

## [3.5.2] - 2026-05-02

## [3.5.1] - 2026-05-02

## [3.5.0] - 2026-05-02

## [3.4.0] - 2026-05-01

## [3.3.7] - 2026-04-30

## [3.3.6] - 2026-04-23

## [3.3.5] - 2026-04-22

## [3.3.4] - 2026-04-21

## [3.3.3] - 2026-04-13

## [3.3.2] - 2026-04-13

## [3.3.1] - 2026-04-12

## [3.3.0] - 2026-04-08

## [3.1.4] - 2026-04-06

## [3.1.3] - 2026-04-06

## [3.1.1] - 2026-04-05

## [3.1.0] - 2026-04-05

## [3.0.15] - 2026-04-04

## [3.0.14] - 2026-04-04

## [3.0.13] - 2026-04-02

## [3.0.12] - 2026-04-02

## [3.0.11] - 2026-04-01

## [3.0.10] - 2026-03-30

## [3.0.9] - 2026-03-29

## [3.0.8] - 2026-03-26

## [3.0.7] - 2026-03-26

## [3.0.6] - 2026-03-24

## [3.0.5] - 2026-03-24

## [3.0.4] - 2026-03-24

## [3.0.3] - 2026-03-24

## [3.0.2] - 2026-03-24

## [3.0.1] - 2026-03-23

## [3.0.0] - 2026-03-23

## [2.0.11] - 2026-03-23

## [2.0.10] - 2026-03-23

## [2.0.9] - 2026-03-23

## [2.0.8] - 2026-03-23

## [2.0.7] - 2026-03-23

## [2.0.6] - 2026-03-23

## [2.0.5] - 2026-03-23

__See [docs/project_log.md](./docs/project_log.md) for detailed AI agent session logs and daily work history.__

## [1.5.9] - 2026-02-06

### Fixed

- server.sh stop race condition - delete from PM2 first (#231)
- ReferringPagesPlugin regex for page names with parentheses (#239)

### Added

- Thumbnail generation with Sharp library (#232)
- Insert from Browse Attachments when editing (#232)
- User-facing Attachments documentation page (#232)

### Changed

- ImagePlugin default display mode from 'float' to 'block' (#236)

---

## [1.5.2] - 2026-02-01

### Fixed

- Configuration Management save no longer redirects away from page (#227)
- Admin Dashboard layout updated (#227)
- User preferences not persisting due to query string nested parsing (#226)
- Create New Page defaults and system-category handling (#225)

---

## [1.5.0] - 2025-12-12

### BREAKING CHANGE - Data Directory Consolidation

All instance-specific data directories have been consolidated under `./data/` for simpler deployment and Docker volume mounting.

#### Migration Required

__Existing installations MUST run the migration script before upgrading:__

```bash
./scripts/migrate-to-data-dir.sh
```

Or with dry-run first:

```bash
./scripts/migrate-to-data-dir.sh --dry-run
```

#### New Directory Structure

See [Project Structure](ARCHITECTURE.md)

```
data/
├── pages/        - Wiki content (was ./pages)
├── users/        - User accounts (was ./users)
├── attachments/  - File attachments (unchanged)
├── logs/         - Application logs (was ./logs)
├── search-index/ - Search index (was ./search-index)
├── backups/      - Backup files (was ./backups)
├── sessions/     - Session files (was ./sessions)
└── versions/     - Page versions (unchanged)
```

#### Config Property Changes

| Property | Old Value | New Value |
| ---------- | ----------- | ----------- |
| `ngdpbase.page.provider.filesystem.storagedir` | `./pages` | `./data/pages` |
| `ngdpbase.user.provider.storagedir` | `./users` | `./data/users` |
| `ngdpbase.search.provider.lunr.indexdir` | `./search-index` | `./data/search-index` |
| `ngdpbase.logging.dir` | `./logs` | `./data/logs` |
| `ngdpbase.audit.provider.file.logdirectory` | `./logs` | `./data/logs` |
| `ngdpbase.backup.directory` | `./backups` | `./data/backups` |

### Added

- __Docker Support__: Simplified Docker deployment with single volume mount
  - Updated Dockerfile for consolidated data structure
  - Updated docker-compose.yml for single `./data` volume
  - Updated Docker documentation (README.md, DOCKER.md)
- __Migration Script__: `scripts/migrate-to-data-dir.sh` for existing installations
- __GitHub Issues__: #169 (LoggingProvider pattern), #170 (BackupProvider pattern)

### Changed

- Marked legacy config properties (`ngdpbase.directories.*`, `ngdpbase.jsonuserdatabase`, etc.)
- Docker now requires only one volume mount instead of multiple

### Documentation

- Updated AGENTS.md with current sprint status
- Updated docs/project_log.md with session details
- Updated docker/README.md and docker/DOCKER.md

## [1.4.0] - 2024-10-16

### Added - Version History Feature (Epic #124)

Complete page versioning system with JSPWiki-style version management.

#### Phase 1-2: Foundation & Core Provider

- __VersioningFileProvider__: File-based storage with complete version history
  - Delta storage using fast-diff algorithm (80-90% space savings)
  - Gzip compression for old versions
  - Checkpoint system every N versions for fast retrieval
  - LRU cache for recently accessed versions
  - Backward compatible with FileSystemProvider
- __DeltaStorage utility__: Efficient diff creation and application
- __VersionCompression utility__: Gzip compression/decompression

#### Phase 3: Version Retrieval & Restoration

- `getVersionHistory()` - Retrieve all versions for a page
- `getPageVersion()` - Get specific version content
- `compareVersions()` - Compare any two versions with diff
- `restoreVersion()` - Restore page to previous version (creates new version)
- Metadata tracking: author, date, change type, comment, content hash

#### Phase 4: Migration & Initialization

- Automatic migration from FileSystemProvider on first startup
- Creates v1 for all existing pages
- Builds centralized page-index.json
- Zero downtime deployment
- Manual migration script: `npm run migrate:versioning`

#### Phase 5: Maintenance & Optimization

- `purgeOldVersions()` - Clean up old versions with retention policies
- Configurable retention: maxVersions and retentionDays
- Milestone preservation (v1, every 10th version)
- Storage analytics and reporting
- CLI maintenance tool: `npm run maintain:*`
- Compression of old versions
- Integrity verification

#### Phase 6: UI Integration

- __REST API Endpoints__:
  - `GET /api/page/:identifier/versions` - List versions
  - `GET /api/page/:identifier/version/:version` - Get version
  - `GET /api/page/:identifier/compare/:v1/:v2` - Compare versions
  - `POST /api/page/:identifier/restore/:version` - Restore version
- __Page History View__ (`/history/:page`):
  - Complete version list with metadata table
  - Visual indicators (current, checkpoints, compression)
  - View, compare, and restore actions
  - AJAX-powered version preview modal
- __Diff Viewer__ (`/diff/:page`):
  - Unified and side-by-side comparison modes
  - Syntax highlighting (additions/deletions/unchanged)
  - Diff statistics
- __Page View Integration__:
  - Version info banner on all pages
  - Info dropdown → Page History link
  - Quick access to version features

#### Phase 7: Testing & Documentation

- __Comprehensive Test Suite__:
  - 28 API endpoint tests (100% coverage)
  - Unit tests for VersioningFileProvider
  - Integration tests for UI workflows
  - Edge case and security testing
- __User Documentation__:
  - Complete user guide (45+ pages)
  - Step-by-step instructions
  - FAQ and troubleshooting
- __API Documentation__:
  - Full REST API reference (25+ pages)
  - Request/response examples
  - Integration examples (React, Node.js)
- __Admin Documentation__:
  - Deployment guide
  - Configuration reference
  - Performance tuning
  - Backup and recovery procedures

### Configuration

New versioning configuration options:

```json
{
  "ngdpbase.page.provider": "versioningfileprovider",
  "ngdpbase.page.provider.versioning.maxversions": 50,
  "ngdpbase.page.provider.versioning.retentiondays": 365,
  "ngdpbase.page.provider.versioning.compression": "gzip",
  "ngdpbase.page.provider.versioning.deltastorage": true,
  "ngdpbase.page.provider.versioning.checkpointinterval": 10,
  "ngdpbase.page.provider.versioning.cachesize": 50
}
```

### Technical Details

__New Files__:

- `src/providers/VersioningFileProvider.js` - Main provider implementation
- `src/utils/DeltaStorage.js` - Diff algorithm wrapper
- `src/utils/VersionCompression.js` - Compression utilities
- `src/utils/VersioningMigration.js` - Migration utilities
- `scripts/migrate-to-versioning.js` - Migration CLI
- `scripts/maintain-versions.js` - Maintenance CLI
- `views/page-history.ejs` - History view template
- `views/page-diff.ejs` - Diff viewer template

__Modified Files__:

- `src/routes/WikiRoutes.js` - Added 4 API + 2 view routes
- `views/view.ejs` - Added version info banner
- `views/header.ejs` - Updated Page History link

__Tests__:

- `src/providers/__tests__/VersioningFileProvider.test.js`
- `src/providers/__tests__/VersioningFileProvider-Maintenance.test.js`
- `src/utils/__tests__/DeltaStorage.test.js`
- `src/utils/__tests__/VersionCompression.test.js`
- `src/routes/__tests__/WikiRoutes.versioning.test.js`

__Documentation__:

- `docs/user-guide/Using-Version-History.md`
- `docs/api/Versioning-API.md`
- `docs/admin/Versioning-Deployment-Guide.md`
- `docs/Versioning-Maintenance-Guide.md`
- `docs/Phase-6-Implementation-Summary.md`
- `docs/planning/Versioning-Implementation.md`

### Performance

- Version retrieval: <100ms for <50 versions
- Diff generation: <500ms for typical pages
- Storage overhead: 10-20% with delta storage + compression
- Memory overhead: ~2MB for 100-entry cache (average 20KB/page)

### Breaking Changes

None. VersioningFileProvider is opt-in and fully backward compatible.

### Migration

To enable versioning:

1. Update config: `"ngdpbase.page.provider": "versioningfileprovider"`
2. Restart application
3. Version history created automatically for all pages

To disable versioning:

1. Update config: `"ngdpbase.page.provider": "filesystemprovider"`
2. Restart application
3. Version data preserved for future re-enabling

### Dependencies

No new dependencies required. Uses existing:

- `fast-diff@1.3.0` (already installed in Phase 1)
- `pako@2.1.0` (already installed in Phase 1)
- `fs-extra@11.3.0` (existing)
- `uuid@9.0.0` (existing)

### Known Limitations

- No pagination for >100 versions per page (acceptable for most use cases)
- No version filtering by author/date in UI
- No bulk operations (restore multiple pages)
- No conflict resolution for concurrent edits during restore

### Future Enhancements

See issue #124 for planned Phase 7+ features.

---

## [1.3.2] - 2024-10-14

### Fixed

- Various bug fixes and improvements

### Documentation

- Enhanced project documentation structure
- Added comprehensive architecture guides

---

## [1.3.1] - 2024-10-10

### Added

- WikiDocument DOM parser
- Enhanced JSPWiki compatibility
- Improved test coverage

---

## [1.3.0] - 2024-10-01

### Added

- Policy-based access control
- Audit trail system
- Admin dashboard
- Time-based permissions

---

## [1.2.0] - 2024-09-15

### Added

- Advanced search functionality
- Multi-criteria filtering
- Category organization
- Plugin system

---

## [1.1.0] - 2024-09-01

### Added

- Image upload functionality
- Inline image support
- Attachment management

---

## [1.0.0] - 2024-08-15

### Added

- Initial release
- Basic wiki functionality
- Markdown support
- File-based storage
- JSPWiki-style links
- Bootstrap UI
- Three-state authentication

---

## Version Numbering

- __Major__ (X.0.0): Breaking changes, major features
- __Minor__ (1.X.0): New features, backward compatible
- __Patch__ (1.0.X): Bug fixes, minor improvements

---

## Links

- [GitHub Repository](https://github.com/jwilleke/ngdpbase)
- [Documentation](./docs/)
- [Issue Tracker](https://github.com/jwilleke/ngdpbase/issues)

---

__Note__: This changelog was formalized starting with version 1.4.0. Previous version entries are abbreviated. For detailed git history, see commit logs.
