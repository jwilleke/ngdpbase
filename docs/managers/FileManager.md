---
name: FileManager
description: "The one door for files (epic #1851): today's attachments read as file records, the one write door (put, every file vetted by ICE) and its record, the places a user may write to, the Upload file dialog, and the migration dry run"
dateModified: '2026-10-30'
category: managers
code: src/managers/FileManager.ts
relatedModules: [AttachmentManager, AssetManager, ImportManager, SharedFolderManager, PolicyDecisionPoint, PolicyInformationPoint]
---

# FileManager

The door for every file the site keeps, decided in epic [#1851](https://github.com/jwilleke/ngdpbase/issues/1851) ([decision log](https://github.com/jwilleke/ngdpbase/issues/1851#issuecomment-6236003946); the 2026-10-30 decisions are in [planning/files.md](../planning/files.md)). It __reads__ today's attachments as file records ([#1852](https://github.com/jwilleke/ngdpbase/issues/1852)) and __writes__ through one door, `put`, into the place the caller chose ([#2148](https://github.com/jwilleke/ngdpbase/issues/2148)), after ICE has vetted the file, and records it ([#2149](https://github.com/jwilleke/ngdpbase/issues/2149)). It owns the Upload file dialog. AttachmentManager is the storage underneath, and records nothing itself. What exists now and what comes later is in the [storage developer guide](../guides/storage-developer-guide.md#files-one-record-one-door).

## The record

`FileRecord` (`src/types/File.ts`) takes its fields from `AssetRecord` by name (`Pick`), since `AssetRecord` is already the internal schema.org shape for a stored file ([schemas.md](../schemas.md) Decision 11), and adds three:

| Field | Meaning |
| --- | --- |
| `id` | Stable identity, kept across renames and moves |
| `filename` | The name links use, unique within its place |
| `name`, `description`, `keywords` | Descriptive metadata (`name` is the title) |
| `encodingFormat`, `contentSize`, `url` | Media type, size, where it is served today |
| `mentions` | The pages that show it |
| `dateCreated`, `author` | Created when and by whom, as recorded |
| `dateModified`, `editor` | Last changed when and by whom |
| `place` | A `FilePlace`, below |
| `owner` | Who it belongs to: the vault's owner, or the public file's uploader when the record names a user; `null` when it does not (`Unknown`, empty, an email used as a name) |
| `systemCategory` | Public files: the default category. Vault files: the category that declares the vault, or `null` |

## The place

`FilePlace` (`src/types/File.ts`) is the one declaration of where a file lives, named by the identifiers the site already uses:

- `{ kind: 'public' }`: the public place (today's shared pool);
- `{ kind: 'vault', owner, vault }`: a user's vault, `pages/vaults/{owner}/{vault}/`;
- `{ kind: 'shared-folder', folder }`: a shared folder, `/shared/{folder}` ([SharedFolderManager](SharedFolderManager.md)). The folders' internal container (`SHARED_FOLDER_OWNER`) is never a vault owner here; `put` refuses a vault named by it.

## API

Every call carries the caller's context.

### Reading

- `list(ctx, { place? })`: every file `ctx` may read, newest first.
- `get(id, ctx)`: one file, or `null`.
- `findByName(filename, ctx, place?)`: the files with that name, one per place. Names compare in Unicode NFC, case kept (#1854), so a macOS NFD file name and the name typed find the same file. `GET /files/public/:name` and `GET /files/vault/:owner/:vault/:name` serve a file through it (below).
- `placesReadableBy(ctx)` (#2150): the places `ctx` can open now, in this order: the public place when the PDP grants `asset-read`; each of the user's own vaults that `readableVaultAssetRecords` opens (a locked sealed vault is left out, not shown empty), an add-on's vault such as `phr` included (operator, 2026-12-11); each shared folder `SharedFolderManager.foldersReadableBy` returns (`shared-folder-read`). Another user's vault is never one, for an administrator neither.
- `contents(ctx, place, { type?, name? })` (#2150): a place's pages and files in one list (`PlaceEntry`, by title), empty for a place `placesReadableBy` does not offer `ctx`. Public pages are `PageManager.listPageRefs` kept by `filterPagesFor` as the reader; a vault's or folder's pages are `listVaultPages`; a folder's files are `AttachmentManager.readableFolderAssetRecords`. `type` is `page`, `file` or the start of a media type (`image`, `application/pdf`); `name` matches any part of a title or file name, any case. Nothing is recorded; opening a folder's page or file is still recorded at its own door. `GET /files` (slice 2) is their one caller; `placeLabel(place)` is public so it can say each place in words.
- `lockedPlacesFor(ctx)` (#2150, slice 3): the user's own sealed vaults whose key this session does not hold, as `{ key, label, place }`: the key and the words for it, never a page or file name, and nothing for anyone else's vault (an administrator, an anonymous or a share visitor gets an empty list). It reads `AttachmentManager.lockedVaultIds`, which asks the same container rule as `ownPrivateStores`. `placesReadableBy` and `contents` still leave the vault out and never read it; `GET /files` lists these marked locked, and choosing one shows the unlock prompt (a link to `/private-store/unlock?next=/files?place=<key>`) and never a list. A place key nobody was offered is still the 404.

- `history(id, ctx, place?)` (#1853, first step): a file's versions, oldest first, as `FileVersionEntry` (`version`, `at`, `by`, `kind` `upload` or `metadata`, `fields` for an edit). The list is kept in the file's own record: the shared index for a public file, the vault's own index for a vault file, so it is sealed when the vault is. A user's upload is version 1; each user edit of a file's description, name, title, keywords or date (the edit doors `AttachmentManager.updateAssetMetadata` and `updateAttachmentMetadata`) appends one, in the same write as the change, so two edits at once number apart. A page linking to or unlinking the file is the system's write and is not a version. A file stored before this has no list: its version 1 is built on read from its upload time and uploader, marked `synthesized: true`, and never written back; its first recorded edit is version 2. It is readable by whoever may read the file, and refuses (`Permission denied`) rather than answer an empty list for a file `ctx` may not read, one that is not there, or a vault that is locked (pass `place` to name the vault). No bytes are copied: this is who changed what, not a store of old files. Bytes-replaced entries and a markdown file's pointer to its page history come later, with #1854 and #2536; there is no route or screen yet.

What a viewer sees is decided by the existing rules: the public place needs `asset-read` from the PDP; vault files are read through AttachmentManager's own vault reads (`readableVaultAssetRecords`), so the container rule decides, owner or delegate, never a role, administrators included. No new permission: files use `asset-*`, pages `page-*` (decision log).

### Writing a file (#2148)

- `placesWritableBy(ctx): Promise<FilePlace[]>`: the places `ctx` may put a file in, in this order: the public place when the PDP grants `asset-upload`; each of the user's own vaults the vault rule lets them upload to (their default vault, and every vault they already have); each shared folder where they hold `shared-folder-file`. A place they may not write to is never listed. Each place is asked exactly as `put` asks it, so what is offered is what the door allows. An affordance: nothing is recorded.
- `put(ctx, place, file, options?): Promise<PutResult>`: the one write door. `file` is `{ bytes, info: { originalName, mimeType, size } }` (`PutFile`); `options` (`PutOptions`) carries `description`, `pageName` (the page that shows it, recorded as a mention; never the place), `keep`, `importedFrom` and `wikiContext`. In order:
  - the place is checked to be one (`Not a place a file can be put in` otherwise);
  - the permission for that place is asked, and a refusal (`Permission denied: …`, which a route answers 401 or 403) stores nothing and records no upload: the public place asks `asset-upload` of the PDP; a vault asks `AttachmentManager.mayInVault` (the container rule, then `asset-upload` with the vault, so `vault-owner` decides and no role reaches in); a shared folder asks `SharedFolderManager.mayInFolder` (`shared-folder-file` on `shared/{folder}`, false for a folder that does not exist);
  - ICE vets it (#2149): `ImportManager.vetFile` reads the type from the bytes (#1624) and has the format's shim clean it (`core.svg` parses the SVG (sanitize-html on htmlparser2, the HTML policy's parser, in XML mode) and rebuilds it from an allow-list of SVG elements and attributes, removing scripts, `foreignObject` and other embedded content, `on…` handlers, unsafe links (`javascript:`, `vbscript:`, `data:text/html` anywhere in a value, a `values` list included; a link is kept only as a fragment, a relative path, http(s) or an embedded raster image), animations that set a link, a DOCTYPE or processing instruction, and any other element or attribute a picture does not use; `core.csv`: HTML in cells, a formula cell gets a leading `'`, in the file's own encoding). The cleaned copy is what is stored. A cleaner that fails refuses the file (`IceVetRefused`) and nothing is stored. Without an ImportManager, `put` refuses: no file is kept unvetted;
  - a place holds a name once (#3246): after vetting and before storing, `put` lists the target place only (the public pool, the caller's vault, one shared folder) without the caller's read permission, so an uploader with `asset-upload` and no `asset-read` is refused too. A held file whose name matches (Unicode NFC, any case: `sameFileName`) and whose bytes differ refuses the file with `FileNameTaken` ("Rename or delete the first file"), and nothing is stored or recorded. The same bytes are not a duplicate: the stores return the existing record as before. The message never describes the held file. The same name in two vaults, or a vault and the public place, is accepted. Files already stored under one name are untouched; `findByName` still returns the newest;
  - a PDF's text layer is read in the same step (#2767) and kept on the file's own record, where the asset search matches it under the file's own read rules; the reading runs in a process the site's thread kills at the time or memory the site allows (#2770), and a PDF that cannot be read, or hits a limit, is vetted and kept all the same, and the reason is logged; the text kept is capped in all per container, the shared pool and each store apart (#2771), and only `max-concurrent` PDFs are read at once, the rest wait up to `max-wait-ms` and are then kept without text (#2772), uploads by hand ahead of an import run's, in turns of their users, with a budget, a breaker, a queue length and a share of it for each user (`max-queue-per-user`) (#2774, #2775), and the reader's process ends with the site's, limits itself and runs confined where built (#2773) (the [storage developer guide](../guides/storage-developer-guide.md#files-one-record-one-door) has the limits);
  - `AttachmentManager.storeInPlace` stores it as the place requires: nobody uploads anonymously (#1926), a vault or folder keeps it in its own store, sealed when the store is (a sealed vault without its key in the session is refused, never written in the clear). It returns the metadata and what the record says, and records nothing;
  - this door records `asset-upload` (`continue`), a sealed place's file by id and store only (#2048), with `cleaned`, the notes of what vetting removed (kinds and counts, never content), when there were any. It returns the metadata, plus `cleaned` when there were notes, so the caller can tell the user.
- `delete(id, ctx, wikiContext?)` (#3276, `ngdpbase.files.storage=records`): deletes a file record and its bytes through `PageManager.deleteFileRecord`, the walk deciding `asset-delete`. `true` when deleted; `false` when there is no such file (never existed, already deleted, another person's vault, a locked vault), as `deletePage` answers for a page; a refusal throws `Permission denied`. The `asset-delete` record is written first and must succeed, and a sealed vault's file is removed unopened and recorded by id and store only. Removal is outright (no trash); its search document is removed with it (#3307), and a document whose record is gone is dropped at the next start. With the switch off it throws and the old pool deletes through `AttachmentManager.deleteAttachment`;
- `recordFileEvent(op, ctx, detail, wikiContext?)`: writes the `asset-upload` or `asset-delete` record (operator, 2026-10-30, #2149: the owner records). A delete is critical: a record that cannot be written throws, tagged `AUDIT_WRITE_FAILED`, before anything is deleted. A sealed store's owner is named by identity `@id`, the username beside it (#2041). AttachmentManager's delete door calls it for a legacy file; `delete` calls it for a record.

### The Upload file dialog (#2149)

- `uploadPlaces(ctx, { path?, pageName? })`: the places `placesWritableBy` lists, each with a key (`public`, `vault:<id>`, `folder:<name>`) and the words the user reads ("Public files", "Your private files", "Your `category` vault", "Shared folder: `name`"), and `defaultKey`: where the user is working (a shared folder's list `/shared/<name>` or one of its pages; a page in one of their own vaults, by its name), when that is offered, else `public` when offered, else the first. Never inferred from whether a page exists.
- `placeForKey(ctx, key)`: the place a key names, only when `placesWritableBy` offers it to `ctx`; otherwise `null`. A vault key is always the user's own vault.
- Routes: `GET /files/places?path=&page=` answers the dialog; `POST /files/upload` (multipart `file`, `place`, `description`) resolves the key and calls `put`, answering `{ attachmentId, name, url, encodingFormat, cleaned }`; a key not offered is refused (403, or 401 when nobody is signed in), a file that could not be checked 422, a name the place already holds 409 (`{ success: false, error }`). `POST /files/replace` takes the same fields and, with `ngdpbase.files.storage=records`, puts the bytes in the file the place holds under the uploaded file's name as a new version of the same id (404 for a name not held or not readable by the caller, 403 for a refusal, 409 with the switch at `legacy`).
- Several files, a folder pick (`webkitdirectory`) or a zip ([#1855](https://github.com/jwilleke/ngdpbase/issues/1855)) do not use `POST /files/upload`: the dialog sends them to the import door (`POST /import`, receiver `core.files-in-place`, `target` the place key, one `paths` entry per file) and shows each file's own status from `GET /import/runs/:runId`. One plain file still goes to `POST /files/upload`, unchanged. The receiver calls `put` for each file, so a sealed vault stores each sealed.
- The dialog is `showUploadFile()` in `views/header.ejs`: in the user menu (Upload file), the editor's Upload button and the asset picker. It has no Private tick and no "attach to this page"; it gives the link to copy, and in the editor inserts it at the cursor.
- `placeForPageUpload(ctx, { pageName?, private?, store? }): Promise<FilePlace>`: where today's page-tied upload goes, kept until [#2149](https://github.com/jwilleke/ngdpbase/issues/2149) and [#2150](https://github.com/jwilleke/ngdpbase/issues/2150) move its callers to a place the user chose: onto a shared folder's page, that folder (saved or not, #2125); onto a vault page, that page's vault, by someone the page lets edit it (#1398); with the Private tick, the uploader's own vault (`store`, or their default; a share visitor is refused); otherwise the public place. `AttachmentManager.uploadAttachment` is this followed by `put`, so in-engine callers (NCM image localization, thumbnails, the folder import, the takeout) write through the one door. The old `/attachments/upload` routes are removed (#2165); `POST /files/upload` is the one upload route. The dialog does not use it.

## The operator inventory and the dry run

`FileManager.openForOperator()` opens a read-only door from the command line: the real `ConfigurationManager` and an `AttachmentManager` whose provider is opened `{ readOnly: true }` (index loaded; no restore applied, no folder created, no start-up migration). Only that instance answers `inventory(ctx)` and `migrationDryRun(ctx)`, and only for an operator context (`jobContextFromOperator`). The engine's own instance refuses them, so no route reaches them.

- `readBytes(id, ctx)` (#3276): with `ngdpbase.files.storage=records`, a record's name, type and bytes when the page walk lets `ctx` view it, else null (absent, refused, locked vault and another person's vault are one answer). `/attachments/:id`, `/files/public/:name`, `/files/vault/...` and `/view/files/:id` (a public file's search hit) read a record through it, and answer a record the walk refuses as a file that does not exist; with `legacy` they ask the old pool as before. Logs `file.read.served` and `file.read.refused` with `store=records|legacy`.
- `inventory(ctx)`: the public files in full, and each vault as counts (files, bytes, how many clash renames), never its names. A sealed vault is counted on disk; its clashes are unknown without the owner's key.
- `migrationDryRun(ctx)`: the inventory planned by `planFileMigration` (`src/utils/fileMigrationPlan.ts`) with the configured values.

Run it with `npm run files:migration:dry` (`-- --as <name>` names who ran it). It writes nothing; a test proves the data folder is byte-identical afterwards.

### The copy (#1859)

`npm run files:migration:copy` writes the plan: the pool goes to the public place as file records (name, owner as identity `@id`, `legacyId` and `legacySha256` kept), and the operator's own unsealed vaults are copied into the same vaults. Originals are only read. A second run copies only what is not yet copied; a record whose `.bin` is missing is written again. Another person's vault and a sealed vault are skipped, listed in the report and never written to the public place, so the report is not "ready to switch" while any is listed or any file failed. `-- --dry` writes nothing. The process holds `ngdpbase.files.storage` at `records` in memory only. The start and end are audited as `file-migration-copy`. Copied public records are not search-indexed until the site reindexes.

## Configuration

| Property | Default | Meaning |
| --- | --- | --- |
| `ngdpbase.files.migration.owner-map` | `{}` | Recorded uploader → username, applied first |
| `ngdpbase.files.migration.default-owner` | `admin` | Owner of a public file whose record names no user |
| `ngdpbase.files.migration.clash-suffix-digits` | `3` | Width of the `-###` suffix |

The write door adds no setting of its own (a cleaning shim is switched by ICE's `ngdpbase.import.shims.<id>.enabled`, and the PDF text step by `ngdpbase.import.engine.pdf-text.*`, [#2767](https://github.com/jwilleke/ngdpbase/issues/2767), listed in the [storage developer guide](../guides/storage-developer-guide.md#what-exists-now-1852-2148)): the places come from `ngdpbase.system-category` (the default vault), the policies in `ngdpbase.access.policies`, and the shared folders SharedFolderManager holds.

## Known gaps

Listed in the [storage developer guide](../guides/storage-developer-guide.md#known-gaps).
