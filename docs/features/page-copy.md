# Copy a page between instances

`POST /api/admin/pages/copy` copies a page in from another ngdpbase instance and keeps its `uuid` and `slug`, so both instances know it is the same page ([#2822](https://github.com/jwilleke/ngdpbase/issues/2822)). It is for seeding or syncing dev and test instances.

## Use

Sign in as an administrator (the `admin-system` permission) and post the page file as the source instance stores it, front matter and body, in `rawContent`:

```json
{ "rawContent": "---\ntitle: Reference Page\nuuid: 11111111-2222-4333-8444-555555555555\nslug: reference-page\nauthor: urn:uuid:...\n---\n\nbody" }
```

| Answer | Meaning |
| --- | --- |
| `201` | Copied. The body has the page `name` and `uuid`. |
| `400` | No `rawContent`; the file has no `title`, `uuid` or `slug`; the `uuid` is not a plain uuid (it names the file on disk); the `slug` contains `/`, `\` or `..`; the file is `private: true` (the provider would give it another slug and author); an `author` or `editor` is not a `urn:uuid:` value (the message lists it); or the page breaks a page or content rule. |
| `403` | The caller does not hold `admin-system`. |
| `409` | A page here already has the same title, uuid or slug, or the title was taken a moment after the check. Nothing is overwritten. |
| `422` | An `author` or `editor` `urn:uuid:` has no account here. `missingUsers` lists every one. A user is never mapped to another. |

## How it works

The route calls `PageManager.copyPage`, which checks the file and the users, then saves through `savePage` with the raw-frontmatter option (the same one the raw editor uses). The page is versioned, indexed for search and audited as `page.create` with `importedFrom: page-copy`, the `uuid`, the `slug` and the file's `author` and `editor` (the actor is the admin who copied it in), with no restart and no stub page on disk. The route logs each copy and each refusal.

## Not yet covered

Local attachments, and checking `system-category` and `access` against the target instance, are later steps.
