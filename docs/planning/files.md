# Files

One file layer: every file the site keeps, pages included, owned by one manager, coming in and going out through one doorway, and seen in one browser. Epic [#1851](https://github.com/jwilleke/ngdpbase/issues/1851) (its [decision log](https://github.com/jwilleke/ngdpbase/issues/1851#issuecomment-6236003946) holds the earlier review); upload work [#2135](https://github.com/jwilleke/ngdpbase/issues/2135); import and export [ICE, #1979](https://github.com/jwilleke/ngdpbase/issues/1979) ([ice-planing.md](ice-planing.md)). Terms follow [docs/GLOSSARY.md](../GLOSSARY.md).

Status: updated 2026-12-28 ([#3277](https://github.com/jwilleke/ngdpbase/issues/3277)). jwilleke confirmed the four answers listed under "The direction of 2026-12-28" on 2026-12-28 ([#1859](https://github.com/jwilleke/ngdpbase/issues/1859#issuecomment-8145560687)). Steps 1 to 3 of the 2026-10-30 build order are built. Step 4 is replaced by the seven slices under "To do".

## Goal

Whatever the type (a page, an image, a video, a PDF), a file is handled like a page: no separate store, indexed the same way, permissioned the same way. The design is the revised how on [#1859](https://github.com/jwilleke/ngdpbase/issues/1859#issuecomment-8142583784), reviewed by @guswillecke on [#1859](https://github.com/jwilleke/ngdpbase/issues/1859#issuecomment-8142686615).

## The direction of 2026-12-28

jwilleke, 2026-12-28: regardless of pages, media, PDFs or any file type, files are handled like pages. A file is kept, listed, searched and shown to people as a page is, with no rules of its own and no separate store. jwilleke confirmed the four answers below on 2026-12-28 ([#1859](https://github.com/jwilleke/ngdpbase/issues/1859#issuecomment-8145560687)):

1. One list and one search over pages and files; the usual page lists (Recent changes, All pages, counts) stay markdown-only.
2. Replacing a file keeps no old binary copies; the history keeps who changed it, when, and the checksum.
3. The 386 pool files on jimstest whose uploader is "Unknown" get the owner `jwilleke`.
4. Files with no text (photos, video, zip) are found by name, description and keywords; PDFs by their text. Other text extractors come later, one type at a time, only if needed.

## Decisions that hold

These are from 2026-10-30 and were checked against master on 2026-12-28.

- One owner: FileManager. It owns where each file lives (public, a vault, a shared folder, the media library), its record, sealing, owner, who can read it, moves, delete and backup. AttachmentManager is the storage underneath it for now.
- MediaManager is a handler, not a second owner. It handles photos and video: the read-only library scan, EXIF/XMP, thumbnails, per-file metadata edits on request. FileManager calls it for a media file ([#1856](https://github.com/jwilleke/ngdpbase/issues/1856), not built). Library maintenance (reindex, rebuild, explain a path) stays an admin tool.
- No file belongs to a page. A page only links to a file. The page-to-upload tie ([#1398](https://github.com/jwilleke/ngdpbase/issues/1398)) goes.
- Uploads are imports, downloads are exports, both through ICE. The Upload file dialog hands the file to ICE; ICE vets it and returns control to FileManager, which stores it in the place the user chose. The editor, the file picker, the `/files` browser and `/import` use that one path.
- The dialog lists only the places the user may upload to: the public pool with `asset-upload`, each of their own vaults, each shared folder where they hold `shared-folder-file`. "Private" and "Attach to this page" are gone.
- Vetting is an ICE stage every file passes before it is stored. The type is read from the bytes, not the name ([#1624](https://github.com/jwilleke/ngdpbase/issues/1624)); `ngdpbase.attachment.allowedtypes` stays site-wide; each format's shim cleans its own kind (HTML in CSV cells, scripts and handlers in SVG). A file that needs cleaning is cleaned, the cleaned copy is kept, and the user is told what was removed.
- One file browser at `/files` for every signed-in user, with Upload file at the top; it replaces the Browse Assets picker and the browsing in `/admin/media`. A Files entry in the main menu leads to it.
- User-facing words say "file", never "attachment". Upload Attachment became Upload file and left the Edit menu.
- `page-*` actions for pages and `asset-*` for other files; there is no `file-*` set. Slice 2 checks that shipped policies for `asset-*` do not hide a file from a reader who holds `page-read` on the same category or folder.
- A file is unique by place plus name and linkable by name. Replacing a file by name makes a new version of the same record, after a warning.
- Every change to a file is a version; only markdown keeps its old content ([#1853](https://github.com/jwilleke/ngdpbase/issues/1853)).
- The uploader owns the file; only the owner or an administrator edits its metadata.
- Migration is copy-first, operator-started, never at boot, and the old pool is deleted only by the operator after verification. A clashing name gets a `-###` suffix and the pages using it are rewritten ([#1859](https://github.com/jwilleke/ngdpbase/issues/1859)). The owner mapping is configuration (`ngdpbase.files.migration.owner-map`, `default-owner`).
- Converting a file to a page keeps the original as cite, keep or none (`OriginalChoice` in `src/ice/types.ts`).

## Completed

Each line was checked on 2026-12-28: the issue is closed, or the pull request is merged.

- Step 1, FileManager writes through one door, `put(ctx, place, file)`, and `placesWritableBy(ctx)` lists the writable places: [#2148](https://github.com/jwilleke/ngdpbase/issues/2148); the one record and one door for every stored file is [#1852](https://github.com/jwilleke/ngdpbase/issues/1852).
- Step 2, ICE vets every file before it is kept, and the Upload file dialog (`GET /files/places`, `POST /files/upload`) offers only writable places: [#2149](https://github.com/jwilleke/ngdpbase/issues/2149), with upload not tied to a page in [#2135](https://github.com/jwilleke/ngdpbase/issues/2135) and [#1855](https://github.com/jwilleke/ngdpbase/issues/1855).
- Step 3, the `/files` browser and picker, Files in the main menu: [#2150](https://github.com/jwilleke/ngdpbase/issues/2150), merged as [#2763](https://github.com/jwilleke/ngdpbase/pull/2763), [#2764](https://github.com/jwilleke/ngdpbase/pull/2764) and [#2796](https://github.com/jwilleke/ngdpbase/pull/2796) (a locked sealed vault shows an unlock link).
- The `/import` screen uploads through the Upload file dialog: [#2163](https://github.com/jwilleke/ngdpbase/issues/2163). `POST /attachments/upload` is removed: [#2165](https://github.com/jwilleke/ngdpbase/issues/2165), merged as [#3238](https://github.com/jwilleke/ngdpbase/pull/3238).
- Several files, a folder or a zip in one upload: [#2828](https://github.com/jwilleke/ngdpbase/pull/2828).
- PDF text is extracted on upload as an ICE step and kept on the record: [#2767](https://github.com/jwilleke/ngdpbase/issues/2767), merged as [#2769](https://github.com/jwilleke/ngdpbase/pull/2769).
- One search over every file type from All sources: [#1857](https://github.com/jwilleke/ngdpbase/issues/1857), merged as [#3121](https://github.com/jwilleke/ngdpbase/pull/3121). File hits widen to every signed-in reader: [#3120](https://github.com/jwilleke/ngdpbase/issues/3120), merged as [#3127](https://github.com/jwilleke/ngdpbase/pull/3127).
- Version list for each file, first step: [#3193](https://github.com/jwilleke/ngdpbase/pull/3193); a vault file's description or filename edit records a version: [#3200](https://github.com/jwilleke/ngdpbase/issues/3200), merged as [#3213](https://github.com/jwilleke/ngdpbase/pull/3213). Both are part of [#1853](https://github.com/jwilleke/ngdpbase/issues/1853), which stays open.
- Link a file by name from a bracket link and in the page render, and serve it by name: [#3216](https://github.com/jwilleke/ngdpbase/pull/3216), [#3234](https://github.com/jwilleke/ngdpbase/pull/3234) (closes [#3231](https://github.com/jwilleke/ngdpbase/issues/3231)) and [#3240](https://github.com/jwilleke/ngdpbase/pull/3240). Part of [#1854](https://github.com/jwilleke/ngdpbase/issues/1854), which stays open.
- "Files" in the menus, the admin page and the editor: [#3220](https://github.com/jwilleke/ngdpbase/pull/3220), step 1 of [#1858](https://github.com/jwilleke/ngdpbase/issues/1858), which stays open.
- Rename a local attachment and rewrite the pages that name it: [#2558](https://github.com/jwilleke/ngdpbase/issues/2558), merged as [#3253](https://github.com/jwilleke/ngdpbase/pull/3253), part of the design in [#2536](https://github.com/jwilleke/ngdpbase/issues/2536) and [attachment-rename-replace-design.md](../design/attachment-rename-replace-design.md).
- The uploader is recorded and an upload with nobody signed in is refused: [#1927](https://github.com/jwilleke/ngdpbase/pull/1927). Files uploaded earlier may still say `Unknown`.
- The migration dry run exists (`src/utils/fileMigrationPlan.ts`, [#1859](https://github.com/jwilleke/ngdpbase/issues/1859)); it changes nothing.

## Changed since 2026-10-30

The earlier text is overtaken in these places.

- "No deduplication" is a decision, but the code deduplicates. A file's id is the SHA-256 of its bytes, and a second copy returns the existing record (`storeAttachmentInternal` and `storeFileInStore` in `src/providers/BasicAttachmentProvider.ts`). The decision stands and the code changes in slice 1 of the plan below; a stable id across renames and replaces cannot hold while the id is a hash.
- The upload form picks a place, not a category ([#2148](https://github.com/jwilleke/ngdpbase/issues/2148), [#2149](https://github.com/jwilleke/ngdpbase/issues/2149)).
- A file's system-category is derived from its vault (`vaultCategory` in `src/managers/FileManager.ts`); a public file takes the default category's. Nothing is stored per file.
- A page moving into a vault takes its files with it ([#1843](https://github.com/jwilleke/ngdpbase/pull/1843), 2026-10-16); the decision log already said so. "Move into vault" still copies shared-pool files in.
- Rename was built on the old store ([#3253](https://github.com/jwilleke/ngdpbase/pull/3253)). Its edit check, `mayEditAttachment` in `src/managers/AttachmentManager.ts`, is a rule for files only (the uploader, or `asset-delete` in the pool; the vault rule in a person's own vault; never a shared folder). That conflicts with "files are handled like pages", so slice 2 moves it onto the page permission walk. [attachment-rename-replace-design.md](../design/attachment-rename-replace-design.md) assumes a hash id and leaves replace-as-a-version out; with record uuids replace is a new version of the same id, so that design is superseded in part.
- PDF text is already kept on upload ([#2769](https://github.com/jwilleke/ngdpbase/pull/2769)) and searched by [#3121](https://github.com/jwilleke/ngdpbase/pull/3121) and [#3127](https://github.com/jwilleke/ngdpbase/pull/3127), in a scan of its own (`FileManager.search`). With `ngdpbase.files.storage=records`, SearchManager finds file records ([#3275](https://github.com/jwilleke/ngdpbase/issues/3275)), and a file's hit carries `kind: 'file'` and opens the file at `/view/files/{uuid}` ([#3308](https://github.com/jwilleke/ngdpbase/issues/3308), `hitUrl` in `src/utils/pageUrl.ts`).
- "A place holds pages and files side by side, with no separate attachments store" is now the goal, and its design is the seven slices below. The decision log's "PageManager stays, with its own index, for a long time" is overtaken: the page index becomes the one index, with files marked by `encodingFormat`.
- The first build order's step 4 (storage layout) is slices 1 to 4 below.

## To do

The design, in short: a file is a front-matter record with a uuid, written by the page provider in the place's folder, with its bytes next to it as `{uuid}.bin`. It is never deduplicated. The same index, search and permission walk run on it; the action name is `asset-*` for a non-markdown record and `page-*` for markdown. Page lists return markdown only by default. `/attachments/{hash}` keeps working through a `legacyId` on each record. A switch, `ngdpbase.files.storage` (`legacy` default, `records`), makes the change reversible. Each slice is its own pull request, with its tests written first and seen failing.

Slices 1 to 4 are sub-issues of [#1851](https://github.com/jwilleke/ngdpbase/issues/1851), each blocked by the one before. [#1859](https://github.com/jwilleke/ngdpbase/issues/1859) keeps slices 5 to 7 and is blocked by slice 4.

1. [#3273](https://github.com/jwilleke/ngdpbase/issues/3273): a file is a record plus bytes on the page path. Page lists do not list it. Two saves of the same bytes make two records. Spell out and test `{uuid}.bin` on the database, Docker and K8s providers, and that sealed vaults and backup and restore carry the `.bin` files. List the operator scripts that walk `pages/` recursively and check each skips non-markdown.
   Built in [#3286](https://github.com/jwilleke/ngdpbase/pull/3286), awaiting review: see the [storage developer guide](../guides/storage-developer-guide.md#a-file-as-a-record-on-the-page-path-3273). The record is `{uuid}.file`, not `.md`; the listing reads each record, and the persisted index waits for slice 3.
2. [#3274](https://github.com/jwilleke/ngdpbase/issues/3274): the same permission walk (`canUserAccessPage`) for a file record, with a parity table over place, audience and the share, token and proxy limits. Check that shipped `asset-*` policies do not hide files from readers who hold `page-read` on the same category or folder. The rename check of [#3253](https://github.com/jwilleke/ngdpbase/pull/3253) moves onto this walk.
3. [#3275](https://github.com/jwilleke/ngdpbase/issues/3275): file records in the same search index as pages, with the same visibility cut; a sealed vault's files go to its own per-store index. A file's search document is marked `kind: 'file'` by the indexer alone, from the file-save path (never from front matter or a name), in the shared index and in a vault's own index; an index saved before the marker is marked in place at the next start, by the `files/{uuid}` key or the record folder's listing, with no record read. A deleted file's document is removed with it, and one whose record is gone is dropped at the next start ([#3307](https://github.com/jwilleke/ngdpbase/issues/3307)): `isSharedIndexable('files/{uuid}')` needs a public record, known from the page provider's directory listing with no file opened. With `ngdpbase.files.storage=records`, `FileManager.search` no longer scans the public pool or the vaults ([#3306](https://github.com/jwilleke/ngdpbase/issues/3306)): its pool is the page path's listing (the same walk as `list`) plus the shared folders' files, the matching rule is unchanged, and the page search index adds a PDF's text through `SearchManager.searchFileIds` (files only, asked before any limit). The All-sources route asks the page search for `kind: 'page'`, so a file is listed once. With the flag at `legacy` the scan stays until the copy and verify slices retire it.
4. [#3276](https://github.com/jwilleke/ngdpbase/issues/3276): FileManager reads and writes records behind `ngdpbase.files.storage`: `put`, `list`, `get`, `findByName`, `history`, rename, replace as a version and delete. Closes the gap that a vault file is not found by name from a vault page.
   Built so far: `put`, `list`, `get` and `findByName` ([#3321](https://github.com/jwilleke/ngdpbase/pull/3321)); `history`, rename and replace by name ([#3349](https://github.com/jwilleke/ngdpbase/pull/3349)); delete of a record, through the page path with the permission walk of #3274 (this slice). Left: shared folders and another person's vault.
5. Copy command (`npm run files:migration:copy`, never at boot), resumable, with clash names through the existing plan, a `legacyId` on each record, old files opened read-only. Part of [#1859](https://github.com/jwilleke/ngdpbase/issues/1859), once rewritten to slices 5 to 7.
6. Verify and catch-up: compare counts and SHA-256, list differences, change nothing; a second run copies only what is new. The switch is the one config value, set by jwilleke. Pages naming a clashing file are rewritten from page content. Part of [#1859](https://github.com/jwilleke/ngdpbase/issues/1859).
7. Delete command, run by jwilleke by hand after reading the verify report. Then [#1858](https://github.com/jwilleke/ngdpbase/issues/1858) steps 2 and 3 and [#3219](https://github.com/jwilleke/ngdpbase/issues/3219) run. Part of [#1859](https://github.com/jwilleke/ngdpbase/issues/1859).

Other open sub-issues of [#1851](https://github.com/jwilleke/ngdpbase/issues/1851), checked on 2026-12-28:

- [#1853](https://github.com/jwilleke/ngdpbase/issues/1853) version history for every type: first step done; "bytes replaced as a version" becomes replace-by-name in slice 4.
- [#1854](https://github.com/jwilleke/ngdpbase/issues/1854) link by name: public files done; vault and shared-folder names are fixed by slice 4. [#3246](https://github.com/jwilleke/ngdpbase/issues/3246) (refuse a second public file with the same name) is open.
- [#1856](https://github.com/jwilleke/ngdpbase/issues/1856) media items in the file layer: after slice 4.
- [#1858](https://github.com/jwilleke/ngdpbase/issues/1858) retire attachments: steps 2 and 3 wait for slice 4 and slice 7.
- [#2164](https://github.com/jwilleke/ngdpbase/issues/2164) an Upload file button on folder pages and [#2166](https://github.com/jwilleke/ngdpbase/issues/2166) clean formulas in `.xlsx` and `.ods` uploads: independent of the slices.
- [#3129](https://github.com/jwilleke/ngdpbase/issues/3129) the year filter and cap on the All sources file export, and [#3130](https://github.com/jwilleke/ngdpbase/issues/3130) the file-hits check after [#3127](https://github.com/jwilleke/ngdpbase/pull/3127): the search screen work continues on top of slice 3.
- [#3217](https://github.com/jwilleke/ngdpbase/issues/3217) rename a file and rewrite links to it by name: partly done by [#3253](https://github.com/jwilleke/ngdpbase/pull/3253); rechecked before slice 4.
- [#3219](https://github.com/jwilleke/ngdpbase/issues/3219) remove the Attachments panel and the ATTACH plugin: after slice 7.
- [#2536](https://github.com/jwilleke/ngdpbase/issues/2536) rename or replace from `/search`: its id rule changes with slice 4.

Decisions of 2026-10 for which no code was found on 2026-12-28, unchanged by this plan: a linked read-only folder as an intake, and a "not converted" marker on files ICE cannot read.

## Links

- Epic [#1851](https://github.com/jwilleke/ngdpbase/issues/1851) and its [decision log](https://github.com/jwilleke/ngdpbase/issues/1851#issuecomment-6236003946)
- Revised how and its review: [#1859](https://github.com/jwilleke/ngdpbase/issues/1859#issuecomment-8142583784), [#1859](https://github.com/jwilleke/ngdpbase/issues/1859#issuecomment-8142686615)
- Upload work [#2135](https://github.com/jwilleke/ngdpbase/issues/2135); ICE [#1979](https://github.com/jwilleke/ngdpbase/issues/1979) and [ice-planing.md](ice-planing.md)
- [storage-developer-guide.md](../guides/storage-developer-guide.md#files-one-record-one-door): details and known gaps of the files door
- [search.md](search.md): how the search engines and the file layer fit together
- [attachment-rename-replace-design.md](../design/attachment-rename-replace-design.md)
- [docs/GLOSSARY.md](../GLOSSARY.md)
