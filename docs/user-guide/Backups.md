# ngdpbase Backup Guide

## Overview

An encrypted backup made from __Admin → Backup__, together with the saved backup key, restores the whole site, including pages, users and settings. You can restore it from Admin → Backup or [onto a new host](../guides/backup-restore-guide.md#restoring-onto-a-fresh-host-from-the-command-line-3402). Only the items listed under [What is NOT in a backup](#what-is-not-in-a-backup) need separate attention.

The full, current detail — every kind of data, what restores, and every known gap — is in the [backup and restore guide](../guides/backup-restore-guide.md). This page is the short version.

---

## Making a backup

- __By hand:__ Admin → Backup → __Create & Download Backup__. The backup is written to the server's backup folder and downloaded as one `.tar`.
- __Automatically:__ turn on automatic backups on Admin → Backup, with a time of day and the days to run. A backup missed while the server was down runs when it is back.
- The server keeps the last 10 backups (`ngdpbase.backup.max-backups`), each with the files beside it.

### When backups stop working

Backups never fail silently ([#1563](https://github.com/jwilleke/ngdpbase/issues/1563)). The `/admin` dashboard lists Backup under "not working", and admins get one "Backups are not working" notification (emailed when notification escalation is on), when:

- __a backup fails__: the backup folder is out of space or can't be written, the encryption fails, a part is missing ("A backup is incomplete"), or the backup does not read back. The banner gives the reason and the date of the last good backup, and it stays — through restarts — until a backup succeeds.
- __no good backup is recent enough__: "No good backup since" a date, or "never" on a site that has none yet (a new site shows it until its first backup). With automatic backups on, that is twice the longest gap between scheduled backups (two days for daily ones); with them off, 7 days. Both are settings (`ngdpbase.backup.stale-interval-multiplier`, `ngdpbase.backup.stale-fallback-days`). It is checked at start and every hour (`ngdpbase.backup.health-check-interval`).

- __the backup folder can't be reached when the site starts__ ([#2808](https://github.com/jwilleke/ngdpbase/issues/2808)): its drive is not connected, or it is connected and the site's account is refused (the banner says which, and names the account). Backups stay switched off and admins get the notification, but only until the folder can be read: the site checks again every hour (the `backup.health` job on Admin → Scheduled Jobs) and, when it can, schedules automatic backups again without a restart. A backup slot missed meanwhile runs once.

Before writing, a backup checks there is room for it — free space at least the last backup's size times 1.5 (`ngdpbase.backup.space-margin`) — and stops with a clear reason instead of writing half a file. After writing, it reads the backup back (decrypt, decompress, parse); one that does not read back is removed and counts as a failure.

Admin → Backup and the dashboard show the last successful backup (when, in your local time, its size and where), the next automatic backup, and the free space at the backup folder.

A backup is one document, `<timestamp>-ngdpbase-backup.json.gz.enc`, and the files beside it: each database as its own encrypted `.db` file, and each folder of files as a `.tar.enc` (attachments, vault files, role membership, identity records, organizations, footnotes, comments, the credentials store, the audit log, file-based job state, add-on files). With `NGDPBASE_BACKUP_KEY` set every one of them is encrypted under it; without it the names end `.json.gz` and `.tar`, and nothing is encrypted (below).

### What IS in a backup

| Data | Where in the backup |
| --- | --- |
| Pages, their history and trash (history and trash with `versioningfileprovider`) | the document |
| Private stores (vaults) and shared folders: pages, history, footnotes, comments, keys — as stored, sealed files still sealed | `<stem>.private-stores.tar`, streamed, with no size cap |
| Attachment files in the shared pool | `<stem>.attachments.tar` |
| Vault files (attachments on vault pages), as stored — never decrypted | `<stem>.vault-attachments.tar` |
| Attachment metadata | the document |
| Footnotes and comments on public pages, and the shared footnote sources | `<stem>.footnotes.tar`, `<stem>.footnote-sources.tar`, `<stem>.comments.tar` |
| Users (accounts, password hashes, preferences) | the document |
| Role membership (who holds which role), identity records (users and contacts), organizations | `<stem>.roles.tar`, `<stem>.persons.tar`, `<stem>.organizations.tar` |
| Settings (`app-custom-config.json`, secrets included) | the document |
| The search index and the keyword vocabulary | the document |
| The application database and add-on databases (with `NGDPBASE_BACKUP_KEY` set) | `<stem>.<name>.db`, encrypted |
| Passkeys, authenticator apps, verified email and phone, known devices, linked sign-ins, proxy grants (with `NGDPBASE_BACKUP_KEY` set; never unencrypted) | `<stem>.credentials.tar.enc` |
| The audit log, with its hash chain | `<stem>.audit.tar.enc` |
| Scheduled-job state kept in files (with a database it is in the database copy) | `<stem>.jobs.tar.enc` |
| Add-on files: forms and submissions, calendars, feed records | `<stem>.forms.tar.enc`, `<stem>.calendar.tar.enc`, `<stem>.feeds.tar.enc` |

### What is NOT in a backup

| Data | How to keep it |
| --- | --- |
| The backup key (`NGDPBASE_BACKUP_KEY`) | save it off the server: Admin → Backup → Show the key to copy it (see What to keep safe) |
| TLS certificate files | reissue them on a new server |
| Shares, notifications | copy `$FAST_STORAGE/` |
| Sign-in sessions | not needed: users sign in again |
| Media files and the media index | back up your media folders at the storage level; the index is rebuilt by a rescan |
| Agent tokens and OpenID Connect grants | create new agent tokens; applications sign in again |
| Settings supplied through the environment, Kubernetes Secrets or the application's root `.env` | set them again on the new host |
| Add-on programs | install the add-ons on the new host; their data is restored |
| The shipped `required-pages` folder | install the application; the site's own copies are restored with its pages |

### What to keep safe

- __The operator: the backup key.__ Every site makes one at first start; every backup, including the `.env` copy (every line but the backup key's), is encrypted under it. Admin → Backup shows its fingerprint, and the dashboard asks for it to be saved off the server until an admin confirms (showing the key needs `config-manage` and a fresh sign-in). On a new server, pass the saved key to the command-line restore through `NGDPBASE_BACKUP_KEY`.
- __The operator, optionally: a copy of `.env`.__ Admin → Backup → __Download .env__ (`config-manage`, fresh sign-in). When the set of keys in `<FAST_STORAGE>/.env` changes — a key the site generates, or a hand edit — the dashboard lists Backup under "needs your attention" and admins get one notification naming the keys added or removed (names only, never values), until an admin downloads the file again and presses __I have saved .env off the server__. That press also records the backup key as saved when the file holds it. The first start with this feature records the keys already there without asking.
- __Each user: their recovery words__, the only way into their private vaults after a forgotten password. Each user with a vault gets one reminder.

### Encryption

- __With `NGDPBASE_BACKUP_KEY` set__ every file of a backup is encrypted under it: the document, every `.tar.enc` and the databases. Each records a short fingerprint of the key (never the key); a restore under another key is refused, and one without the key can't read anything.
- __Without it__ the backup is __not encrypted__: the document holds password hashes and settings with their secrets, the `.tar` files hold attachments and records as they are on disk. The credentials store and the databases are left out. The missing key is shown on the admin dashboard under "Working, but needs your attention", since backups still run for as long as it lasts, and admins get one notification about it, "Backups are not encrypted", the first time only, naming what is left out; a backup sends no notice of its own for that. A part missing for any other reason still notifies admins at every backup ("A backup is incomplete", naming only that part). A restore of the rest of the site also needs the key, since it starts with a complete backup of the live data.

---

## Databases

When `ngdpbase.database.provider` is `sqlite`, every backup also copies the application database and every declared add-on database, on or off ([#1723](https://github.com/jwilleke/ngdpbase/issues/1723)):

- Encrypted under `NGDPBASE_BACKUP_KEY` (environment or instance `.env`, never config; use a value different from `NGDPBASE_DATABASE_KEY`). Keep a copy of the key outside the backups.
- Without the key no database is backed up and nothing unencrypted is written; the dashboard shows the database manager degraded and each backup notifies admins that it is incomplete.
- All databases are copied at one point in time, on a worker thread, while the site runs.
- `ngdpbase.database.backup.worker-timeout-ms` (default `3600000`) caps how long the copy may run.

---

## Restoring

### The whole site (Admin → Backup)

__Admin → Backup → Restore the whole site__, on every site ([#1945](https://github.com/jwilleke/ngdpbase/issues/1945)): pick a backup stored on the server, type the site name, and restart when the notification says it is staged. It needs `config-manage` and a fresh sign-in, as the other backup actions do. The card lists what it puts back and what it does not, before you confirm.

- It puts back the pages (with history, trash, private vaults and shared folders), user accounts, settings, the keyword list, databases, attachment files, role membership, identity records, organizations, footnotes and comments of public pages, the credentials store, the audit log, file-based job state and add-on files, all together or none of them.
- The instance `.env` (the site's keys and secrets) comes back only from an encrypted backup, and an encrypted backup needs the same backup key on this server.
- A fresh backup of the current data is taken first; restoring it undoes the restore. Nothing changes until you restart the site, and the site never restarts by itself. The current data is kept beside the restored data as `*.pre-restore`.
- A staged restore is shown there and can be cancelled or replaced (with the same typed confirmation); a second restore is never started over it silently.

Details: [the backup and restore guide](../guides/backup-restore-guide.md#restoring-the-whole-site).

### The databases only (Admin → Backup)

On a site that keeps databases, __Restore the databases only__ is the second option below it: the same steps, but __only the databases are restored__; everything else is not changed. It is not offered while a whole-site restore is staged. Details: [DatabaseManager.md](../managers/DatabaseManager.md#backup-and-restore).

### Not restored

After any restore is put in place, admins get a __critical__ notification ("Critical: a restore did not bring everything back") listing what it did not bring back. The list is known before a restore too:

- shares and notifications (they stay as they are), sign-in sessions, TLS certificate files, the media library and its index, agent tokens and OpenID Connect grants;
- the backup key, which the site keeps itself; the database key also stays as it is unless the new site has none, in which case it comes from the encrypted backup;
- for a databases-only restore, everything but the databases;
- anything the backup left out, such as the credentials store of a backup taken without the key.

The notification also names each scheduled job that ran between the backup and the restore, with its last run time and result. Those runs are not in the restored job history, and a restore never runs a job again: a run the backup caught in progress is closed as cut off, and each schedule goes on from the next time after the restart. Decide yourself whether any of them needs running again.

### A new host (command line)

Install ngdpbase on the new host and, before starting it, run the [command-line restore](../guides/backup-restore-guide.md#restoring-onto-a-fresh-host-from-the-command-line-3402) for bare metal, Docker or Kubernetes with the backup and the saved backup key. Install any missing add-ons it names, start the site, and sign in. Then restore the media library and rescan it, reinstall TLS certificates, and recreate share links and agent tokens.

---

## What About Media Files?

Media files (photos, videos in your media library) are __never__ included in the ngdpbase backup: ngdpbase indexes them but does not own them, and they are usually far too large. __Back up media files at the storage/NAS level.__ The media index can be rebuilt at any time with a rescan.
