---
name: FileConsentProvider
description: Consent records — one append-only JSONL file per account under the consent folder (#1603)
dateModified: '2026-10-22'
category: providers
code: src/providers/FileConsentProvider.ts
---

# FileConsentProvider

Storage for [ConsentManager](../managers/ConsentManager.md) ([#1603](https://github.com/jwilleke/ngdpbase/issues/1603)). It stores and reads; ConsentManager decides who may write what.

- __One file per account:__ `<ngdpbase.consent.storagedir>/<username>.jsonl`, named by the account's stored username (URI-encoded), one JSON record per line.
- __Append only:__ an acceptance adds a line; nothing is rewritten. The only other change is removing the whole file when the account is deleted.
- __Default mode:__ the folder and files take the site's umask, like the rest of FAST_STORAGE ([#2744](https://github.com/jwilleke/ngdpbase/issues/2744)). A folder made owner-only by an earlier release keeps that mode.
- __Durable:__ each line is written and flushed to the device (`fsync`) before `append` returns.
- A line that does not parse is logged and skipped; the rest of the file still reads.

| Method | For |
| --- | --- |
| `initialize()` | create the folder |
| `list(username)` | every record, oldest first; none when there is no file |
| `append(username, record)` | add one record |
| `remove(username)` | remove the file; true when there was one |
