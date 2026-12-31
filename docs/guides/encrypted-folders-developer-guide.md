---
name: Encrypted folders developer guide
description: What is encrypted on a site and with which key — vaults per kind, shared folders, the states a vault can be in, who may read and file, where an owner or admin looks today, what to save, and the known gaps
dateModified: 2026-12-26
category: guides
relatedModules: [SharedFolderManager, PageManager, AttachmentManager, ConfigurationManager, PolicyInformationPoint]
---

# Encrypted folders developer guide

Two systems seal files on disk. They look alike and are not the same system. This page says what each one holds, which key opens it, where a person can see it today, and what is missing. Every claim was read from the source on the default branch on 2026-12-26. A claim that could not be confirmed in code is marked "not verified".

The designs are [private-stores.md](../private-stores.md), [system-category.md](../system-category.md) and [shared-folders.md](../planning/shared-folders.md). The storage rules for add-ons are in the [storage guide](storage-developer-guide.md).

Never print or paste a key, a recovery word, `.env` or `keys.json` into an issue, a log, a PR or a chat.

## Definitions (plain English)

- __Vault__ — a user's personal private space. Only that user can unlock it, with their password, an enrolled passkey, or their 12 personal recovery words. Even a site admin cannot read an encrypted vault. Each kind of page, such as general pages, captures or the journal, has its own vault, and each kind may be encrypted or not encrypted.
- __Shared folder__ — a locked folder shared by a group. It is always encrypted, protected by the site's organisation key and 12 organisation recovery words. The server opens it automatically for anyone whose role or policy allows them to read or add pages there, so users never enter a separate folder key.

In one line: vaults are private to one person; shared folders are encrypted for a group by permission.

## The two systems side by side

| | Vaults | Shared folders |
| --- | --- | --- |
| Whose | One user's | The organisation's |
| Where | `pages/vaults/<user>/<vault>/`, where `<vault>` is the last folder of the kind's `privatestore` value (for `general` it is `default`, so `pages/vaults/<user>/default/`) | `pages/vaults/shared-folders/<name>/`, URL `/shared/<name>` |
| What decides if it is sealed | The kind's `encrypt` flag (a `system-category` entry) | Nothing. Every shared folder is sealed, always |
| The key | A random key made for the user, never derived from the password. It is stored three ways: wrapped by a key from the password (`passwordWrap`), wrapped by the 12 recovery words (`recoveryWrap`), and, for each passkey enrolled while the vault was unlocked, wrapped by a key from that passkey's PRF output (`passkeyWraps`, #1700) | The organisation key `NGDPBASE_SHARED_FOLDERS_KEY` in the instance `.env`, plus a key per folder in `keys.json` under the shared-folders storage folder |
| Recovery words | 12 words per user, shown once at the vault door | 12 organisation words, made on Admin → Backup |
| `store.json` | In each vault. `encrypt: true` once sealed, with the wrapped key | In each folder. `encrypt: true`, with no wrapped key, because the folder's key is in `keys.json` |
| Who opens it | The owner, signed in with the key unlocked | Anyone the policies allow (`shared-folder-read`, `shared-folder-file`) |

`keys.json` sits under `ngdpbase.shared-folders.storagedir` (default `${FAST_STORAGE}/shared-folders`). `SharedFolderManager` reads the organisation key once at start. Nobody types it.

## What decides encryption for a page

1. The page's kind. A page is in a `system-category`. If it is private, it goes in the vault of that kind. Only an entry with a `privatestore` has a vault.
2. The kind's `encrypt` flag. `general` and `capture` ship with `encrypt: false` (`config/app-default-config.json`). `encrypt: true` means the pages are always private.
3. The vault's `store.json`. It says whether this one copy is sealed. The flag says whether it must be.
4. The add-on that declares a kind. `journal` is declared by the journal add-on with `encrypt: "site"`: its vault is sealed exactly when the site's default vault is (`ngdpbase.system-category.general.encrypt`), so a site that encrypts everything gets sealed journal vaults for new users. An add-on that declares `encrypt: true` keeps it. A site value for an add-on's `encrypt` is ignored with a warning ([system-category.md](../system-category.md#system-categories-that-add-ons-bring)).

The site's config can set `encrypt` only on the site's own entries. Setting it to `true` closes the existing plaintext vaults of that kind. That is the operator's decision, not a default.

A shared folder skips steps 2 to 4. `createFolder` writes `store.json` with `encrypt: true`, and no code path turns that off. An admin can remove a folder, but only while it is empty (`removeFolder`, #3066).

## The states a vault can be in

`readVaultSealState` gives one of four answers. It compares the kind's flag with the vault's `store.json`.

| State | The kind is sealed | `store.json` | Reads and writes |
| --- | --- | --- | --- |
| `plain` | No | none, or `encrypt` not true | Allowed, in the clear |
| `sealed` | Either | `encrypt: true` | Allowed, sealed with the vault's key. Refused when this session does not hold the key |
| `unopened` | Yes | none | Refused with `SealedVaultRefusedError`. A synchronous page lookup reads nothing and logs one warning |
| `mismatch` | Yes | there, but not sealed (or unreadable) | Refused, the same way, until the owner seals it from its door ([#3089](https://github.com/jwilleke/ngdpbase/issues/3089)) |

A fifth case is not a state: a `sealed` vault that holds a file in the clear. `findPlaintextInSealedVaults` finds these by the first bytes of each file. The vault keeps working.

At startup `PageManager` calls `findUnsealedVaults` and `findPlaintextInSealedVaults`. If it finds anything it logs an error, marks the dashboard and notifies admins. It moves, seals and deletes nothing. The dashboard item links to `/admin/stores`, and each owner encrypts their vault from its door with the Encrypt button on `/my/vaults` (`sealStoreInPlace`, [#3089](https://github.com/jwilleke/ngdpbase/issues/3089); see [private-stores.md](../private-stores.md#sealing-a-vault-in-place)).

### Opening a vault

A user opens a sealed vault at `/stores/<kind>`. The first time, when the user has no key yet, the door asks for their password, makes the user's random key, wraps it by the password and by 12 recovery words it shows. Nothing is written until they type the words back. Then `commitStoreCopy` writes the user's key file and `store.json`, in that order, each written only if it does not exist, so neither can be overwritten. When the user's key is already unlocked in the session, the door creates the copy at once, with no words step; so does an unencrypted kind (`docs/private-stores.md`, "The door").

Files made before the door was opened are not converted when the door creates the vault. The owner can encrypt them afterwards from the door ([#3089](https://github.com/jwilleke/ngdpbase/issues/3089)). See [the gaps](#known-gaps-and-agreed-direction).

## The shared-folder life cycle

1. __Words first.__ An admin makes the 12 organisation words on Admin → Backup and types them back to confirm. `createFolderKey` refuses until they are confirmed, so no folder key is ever protected by words nobody saved.
2. __Shipped folders.__ `default` and `executive` (`SHIPPED_SHARED_FOLDERS`) are made once the words are confirmed. `ensureShippedFoldersAtBoot` makes any that are missing at every start, unless the site turned shared folders off (`ngdpbase.shared-folders.enabled: false`, #3066). It is best effort: a failure is logged and start-up goes on.
3. __A new folder.__ An admin makes one on `/admin/shared-folders` (or on Admin → Backup). `createFolder` records `shared-folder-create`, makes the folder key in `keys.json`, then writes the folder's `store.json`. The name is lower-case letters, digits and single hyphens.
4. __Who may read and file.__ These are two permissions, `shared-folder-read` and `shared-folder-file`. A policy scopes each to `shared/<name>`.
   - `shared-folder-default`: every signed-in user (role `vault-owner`) may read and file in `default`.
   - `executive`: executives read every folder (`shared-folder-executive-read`) and file in `executive` (`shared-folder-executive-file`).
   - `shared-folder-admin`: admins may read and file in every folder, but only with authentication level 2 or higher (`subject:aal` at least 2).
   - A new folder is open to admins and readable by executives, and by nobody else until a policy names it. `/admin/shared-folders` writes the site's policies `shared-folder-access-<name>-read` and `-file`. Changing them also needs a fresh sign-in (`config-manage`).
5. __Words and keys.__ A new set of words (`admin-system` plus a fresh sign-in) seals every folder key for the new words and retires the old ones.

A refused reader gets the same 404 as a folder that is not there.

## Where a user and an admin look today

| Page | Who | Shows | Does not show |
| --- | --- | --- | --- |
| `/my/vaults` | The user | Each vault, its pages and a badge: Encrypted, Not encrypted (a plain kind) or Needs attention (a sealed kind `unopened` or `mismatch`), a note when a sealed kind is `unopened` or `mismatch`, and one Encrypt button on each vault that is not encrypted. The left menu links here through one My Private Pages entry for a signed-in person with a vault or a readable shared folder (#3479). It is not shown to anonymous visitors, to a person with neither a vault nor a readable shared folder, or while acting for someone else. | Shared folders |
| A vault or shared-folder page, and its Page Information | Whoever may read the page | The same badge in the page header, and a Store row (Vault or Shared folder) with an Encryption row | Anything for a page the viewer cannot read |
| `/stores/<kind>` | The user | The vault door: password, then 12 words | |
| `/admin/backup` | Admin | The organisation words, the shared-folders key, `.env` and key downloads, the form to make a folder | |
| `/admin/shared-folders` | Admin | Each folder with an Encrypted or Not encrypted badge, who may read and file, other policies in force, a form to make a folder, and a button to remove an empty folder (#3066, #3075) | One summary of every user's vaults |
| `/shared` | A signed-in user | The folders that user may open, each with an Encrypted or Not encrypted badge. The header menu links here (#3075) | |
| `/shared/<name>` | A reader | The folder's pages, an Encrypted or Not encrypted badge, and a New page link to `/create?folder=<name>` if they may file (#3075, #3076) | |
| `/create` | A user | One Create Page form with a "Where does it go?" list of the user's vaults and the shared folders they may file in, each marked Encrypted or Not encrypted, going straight to the editor (#3076) | |

A folder an admin makes is encrypted with no prompt and no choice. Jim dropped that prompt (requirement 9 of #3064): a site decides once, with `ngdpbase.shared-folders.enabled`.

No page yet shows one summary of what is encrypted across vaults and shared folders. The owner can encrypt a vault that is still in the clear from its door, with the button on `/my/vaults` ([#3089](https://github.com/jwilleke/ngdpbase/issues/3089)). See [the agreed direction](#agreed-direction-jim-2026-12-26).

## Keys, words and backups

What to save, and where:

| Item | Save | Do not save |
| --- | --- | --- |
| `NGDPBASE_SHARED_FOLDERS_KEY` (in the instance `.env`) | A copy of `.env` off the server. Admin → Backup downloads it and records a fingerprint when an admin confirms it is saved | In the repo, a ticket, a chat, or the same disk as the backups it protects |
| `keys.json` | It is backed up with the site (`backupFolders`) | Alone. Without the key and the words, the folders are lost for good |
| The 12 organisation words | On paper or in a password manager, away from the server and away from `.env` | On the server. The site never writes them to disk |
| A user's 12 words | The user keeps them. Any one of the password, the 12 words, or an enrolled passkey (its PRF output, used at sign-in) opens the vault. With none of them, it cannot be opened | |

The words sheet is made by the __Download as a file__ button. The file is named `<site>-shared-folders-recovery-words.txt` (`recoveryWordsFilename`). `sendRecoveryWords` sends it in the response. `src/utils/recoveryWordsFile.ts` has no call that writes a file. The words wait in memory for `ngdpbase.shared-folders.words-pending-minutes` (default 15), and are gone once confirmed.

How to check, without reading a secret:

- `SharedFolderManager` marks the site degraded when the key is missing, the keys cannot be read, or the key does not match the fingerprint in `keys.json`. Read the dashboard and the log line, which names the problem and never the key.
- `ls -l` on `keys.json` shows an owner-only file (`0600`), or `0660` when `ngdpbase.security.shared-group` is on (`secretFileMode()`). Do not open it.
- Open `/admin/shared-folders` as an admin. A folder listed there has a key and a place.
- Restore a backup on a scratch site with the saved `.env` and read a page from `default`. This was not run for this guide.

## Known gaps and agreed direction

The gaps below were tracked by [jwilleke/ngdpbase#3064](https://github.com/jwilleke/ngdpbase/issues/3064), "Encrypt existing vault files, and let a site encrypt the journal vault", which is now closed. What is still missing is listed first.

### Still missing as of 2026-12-26

- __Files in the clear inside a vault that is already sealed are not converted.__ The owner can now encrypt a vault that is not sealed yet, from its door ([#3089](https://github.com/jwilleke/ngdpbase/issues/3089), PR #3094). Files in the clear inside a vault that is already sealed ([#1836](https://github.com/jwilleke/ngdpbase/issues/1836)) are not converted.
- __No encryption summary.__ No page shows, in one place, which vault kinds and shared folders are encrypted and whether what is on disk matches.

### Closed since 2026-12-25

- __Per-folder label and menu link__ (#3075, PR #3081): `/admin/shared-folders`, `/shared` and `/shared/<name>` show an Encrypted or Not encrypted badge, and the header menu links to `/shared`.
- __Shared folders can be turned off and removed__ (#3066, PR #3068): `ngdpbase.shared-folders.enabled: false` stops shared folders, and an admin can remove an empty folder.
- __One create flow__ (#3076, PR #3082): `/create` has the "Where does it go?" list, and `/shared/<name>` links to it.
- __The journal vault follows the site's encryption setting__ (#3090, PR #3093): the journal add-on declares `encrypt: "site"`, so a new journal vault is sealed exactly when the site's default vault is.
- __The owner can encrypt an existing vault from its door__ (#3089, PR #3094): `/my/vaults` has one Encrypt button on each vault that is not encrypted, and the door seals the files already there. `/admin/stores` lists every user's vault with its status, and the button shows only on the signed-in administrator's own vault.
- __Needs attention badge__ (#3089, PR #3094): `/my/vaults` and `/admin/stores` show Encrypted, Not encrypted (a plain kind) or Needs attention (a sealed kind `unopened` or `mismatch`).

### Agreed direction (Jim, 2026-12-26)

Jim approved this direction for #3064. Part of it shipped in PR #3094, and the page-view badge (#3098) and the admin shared-folder encrypt (#3100) shipped after it; the Encryption Summary is not built yet.

- __Encryption Summary.__ Not built yet. A read-only page that shows what is in force now, in the style of the Security Policy Summary on `/admin/roles`. It sits on `/admin/roles` beside that summary, or on a sibling page linked from `/admin/roles`, `/admin/shared-folders` and `/admin/backup`.
  - __Personal vaults, by page kind:__ the kind, its policy (Encrypted or Not encrypted, noting when an add-on fixes it), and its actual state on disk (OK, or a clear warning when a vault is unopened, mismatched, or still holds unencrypted files).
  - __Shared folders:__ one status line for the site key and the organisation recovery words (Ready, Needs setup or Degraded), then each folder with its encryption (Encrypted), who can read it and who can add pages.
- __The same summary for users.__ Not built yet. `/my/vaults` shows the same plain-English summary and status for each of the user's own vaults.
- __The same badges everywhere.__ Partly built. `/my/vaults` and `/admin/stores` use three badges: __Encrypted__, __Not encrypted__, and __Needs attention__ (PR #3094). `/admin/shared-folders` shows Needs attention too when a folder holds files that are not encrypted ([#3100](https://github.com/jwilleke/ngdpbase/issues/3100)); `/shared` and `/shared/<name>` still show only Encrypted or Not encrypted. The page view and Page Information show the encryption status ([#3098](https://github.com/jwilleke/ngdpbase/issues/3098), PR #3112).
- __Encrypt existing files, by whoever holds the key.__ Built. For a vault, the owner can encrypt it from its door with the button on `/my/vaults`, because only the user holds their vault key (PR #3094). For a shared folder, __an admin__, who uses the organisation key, can encrypt the files that are not encrypted with the button on `/admin/shared-folders` ([#3100](https://github.com/jwilleke/ngdpbase/issues/3100)).

## Code map

| Part | File | Tests |
| --- | --- | --- |
| Seal state of a vault: `readVaultSealState`, `kindIsSealed` | `src/utils/privateStoreMeta.ts` | `src/utils/__tests__/privateStoreMeta.test.ts` |
| Refusing a sealed kind's unopened vault: `storeFileIO`, `moveStoreFolder` | `src/utils/privateStoreFiles.ts` | `src/utils/__tests__/privateStoreFiles.test.ts` |
| Plaintext checks: `findUnsealedVaults`, `findPlaintextInSealedVaults`; writing the copy: `commitStoreCopy` | `src/utils/privateStoreDoor.ts` | `src/utils/__tests__/privateStoreDoor.test.ts` |
| The report at startup: `reportUnsealedVaults` | `src/managers/PageManager.ts` | `src/managers/__tests__/PageManager.sealedKindVault.test.ts` |
| Recovery words sheet: `recoveryWordsFilename` | `src/utils/recoveryWordsFile.ts` | `src/utils/__tests__/recoveryWordsFile.test.ts` |
| Shared folders: `createFolder`, `ensureShippedFolders`, `mayInFolder` | `src/managers/SharedFolderManager.ts` | `src/managers/__tests__/SharedFolderManager.test.ts`, `src/managers/__tests__/SharedFolderManager.access.test.ts` |
| Policy checks for a folder | `src/security/PolicyInformationPoint.ts` | `src/security/__tests__/PolicyInformationPoint.sharedFolder.test.ts` |
| Pages in a folder | `src/managers/PageManager.ts` | `src/managers/__tests__/PageManager.sharedFolder.test.ts` |
| Files in a folder | `src/managers/AttachmentManager.ts` | `src/managers/__tests__/AttachmentManager.sharedFolder.test.ts` |
| Routes: `storeDoorEnter`, `myPrivatePagesPage`, `sharedFoldersPage`, `sharedFolderPage`, `adminSharedFolders`, `adminSharedFoldersWordsExport` | `src/routes/WikiRoutes.ts` | `src/routes/__tests__/WikiRoutes.sharedFoldersAdmin.test.ts`, `src/routes/__tests__/WikiRoutes.sharedFoldersWords.test.ts` |
| Vault list view | `views/my-list.ejs` | |
| Shared folder views | `views/admin-shared-folders.ejs`, `views/shared-folder.ejs`, `views/_recovery-words-show.ejs` | |
| New page form | `views/create.ejs` | |
| Kinds and policies: `ngdpbase.system-category`, `shared-folder-default`, `shared-folder-admin` | `config/app-default-config.json` | |
| Journal's kind | `addons/journal/config/default-config.json` | |
| Manager reference | `docs/managers/SharedFolderManager.md` | |
