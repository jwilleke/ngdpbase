---
name: Encrypted folders developer guide
description: What is encrypted on a site and with which key — vaults per kind, shared folders, the states a vault can be in, who may read and file, where an owner or admin looks today, what to save, and the known gaps
dateModified: 2026-12-25
category: guides
relatedModules: [SharedFolderManager, PageManager, AttachmentManager, ConfigurationManager, PolicyInformationPoint]
---

# Encrypted folders developer guide

Two systems seal files on disk. They look alike and are not the same system. This page says what each one holds, which key opens it, where a person can see it today, and what is missing. Every claim was read from the source on the default branch on 2026-12-25. A claim that could not be confirmed in code is marked "not verified".

The designs are [private-stores.md](../private-stores.md), [system-category.md](../system-category.md) and [shared-folders.md](../planning/shared-folders.md). The storage rules for add-ons are in the [storage guide](storage-developer-guide.md).

Never print or paste a key, a recovery word, `.env` or `keys.json` into an issue, a log, a PR or a chat.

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

A shared folder skips steps 2 to 4. `createFolder` writes `store.json` with `encrypt: true`, and no code path in `SharedFolderManager` removes a folder or turns that off.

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

Files made before the door was opened are not converted. There is no "encrypt existing files" step. See [the gaps](#known-gaps-as-of-2026-12-25).

## The shared-folder life cycle

1. __Words first.__ An admin makes the 12 organisation words on Admin → Backup and types them back to confirm. `createFolderKey` refuses until they are confirmed, so no folder key is ever protected by words nobody saved.
2. __Shipped folders.__ `default` and `executive` (`SHIPPED_SHARED_FOLDERS`) are made once the words are confirmed. `ensureShippedFoldersAtBoot` makes any that are missing at every start. It is best effort: a failure is logged and start-up goes on.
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
| `/my/vaults` | The user | Each vault, its pages and a badge: Encrypted, Not encrypted (a plain kind) or Needs attention (a sealed kind `unopened` or `mismatch`), a note when a sealed kind is `unopened` or `mismatch`, and one Encrypt button on each vault that is not encrypted | Shared folders |
| A vault or shared-folder page, and its Page Information | Whoever may read the page | The same badge in the page header, and a Store row (Vault or Shared folder) with an Encryption row | Anything for a page the viewer cannot read |
| `/stores/<kind>` | The user | The vault door: password, then 12 words | |
| `/admin/backup` | Admin | The organisation words, the shared-folders key, `.env` and key downloads, the form to make a folder | |
| `/admin/shared-folders` | Admin | Each folder, who may read and file, other policies in force, a form to make a folder | An Encrypted label |
| `/shared` | A signed-in user | The folders that user may open | An Encrypted label. No menu link points here (not verified for add-on menus) |
| `/shared/<name>` | A reader | The folder's pages, and a New page box if they may file | An Encrypted label |
| `/create` | A user | The new page form, with a Private box that follows the chosen kind | A shared-folder choice |

A folder an admin makes is encrypted with no prompt and no choice. Shared folders have their own New page box on `/shared/<name>`, so there are two ways to start a page.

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

## Known gaps as of 2026-12-25

Each gap below belongs to [jwilleke/ngdpbase#3064](https://github.com/jwilleke/ngdpbase/issues/3064), "Encrypt existing vault files, and let a site encrypt the journal vault".

- __Existing files are encrypted by their owner.__ Turning `encrypt` on for a kind does not convert files already there. They stay in the clear, and the vault is closed until its owner encrypts it from its door ([#3089](https://github.com/jwilleke/ngdpbase/issues/3089)). Files in the clear inside a vault that is already sealed ([#1836](https://github.com/jwilleke/ngdpbase/issues/1836)) are not converted.
- __No per-folder label.__ `/admin/shared-folders` and `/shared/<name>` do not say that a folder is encrypted.
- __No prompt at folder creation.__ An admin who makes a folder is not asked, and not told, that it is encrypted.
- __Shared folders are always encrypted and cannot be removed.__ There is no switch and no delete.
- __No menu link to `/shared`.__ The list is reachable by its address, and by the breadcrumb on a folder page.
- __Two create flows.__ `/create` has no shared-folder choice. A shared folder has its own New page box.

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
