# A knowledge graph of assets, and an ontology for it

Status: proposal, 2026-12-31 ([#3508 Planning paper: a knowledge graph of assets and an ontology](https://github.com/jwilleke/ngdpbase/issues/3508)). Nothing in this paper is built yet. The code references were read on master 5.70.42.

## Goal and non-goals

jwilleke asked whether ngdpbase would benefit from a knowledge graph of its assets (pages, files and the people who create them), and from an ontology. A knowledge graph is a list of things and the named links between them, such as "this page links to that page" or "this file was created by that person". An ontology is the agreed list of the kinds of things and links, with a meaning for each.

Short answer: yes, but ngdpbase already stores most of this graph without calling it one. The useful step is to write the links down in one agreed form and make them easy to query. It is not to add a graph database.

Non-goals: a new database, a new query language, a home-made vocabulary, and changing who may read anything. The graph describes relations; the existing permission checks still decide access.

## The graph ngdpbase already has

| Relation | Where it lives today |
| --- | --- |
| A page links to a page | The link graph in `RenderingManager` (`src/managers/RenderingManager.ts`, `linkGraph`), used for backlinks. It holds public pages only; a person's own vault pages are added for them by `getReferringPagesFor`. |
| A page uses a file | The file's `mentions` list: `AttachmentMetadata.mentions` in `src/managers/AttachmentManager.ts` for the public pool, and `StoreFileEntry.mentions` in `src/types/Provider.ts` for vault files. `syncPageMentions` updates it on every page save. `page-assets-index.json` (`AssetManager`) is a second reverse index, for shared content only. |
| Who links to an asset | `AssetManager.assetReferrers` (`src/managers/AssetManager.ts`, #3318) already answers "what links to this page or file?" for the delete warning and the orphan files list (#3319). It names only what the asker may open and counts the rest. |
| A page's author | Front matter `author`, stored as the identity URN (`urn:uuid:…`) since #2097 (`PageManager`, `src/managers/PageManager.ts`). On a vault page, the provider writes the vault owner's URN as author (`src/providers/FileSystemProvider.ts`). |
| A file's creator | The file record's `author` (the uploader), stored as an identity URN (`FileManager`, `src/managers/FileManager.ts`). Old records can still hold a username or `Unknown`. |
| Which vault a page is in | The page name, `vaults/{owner}/{vault}/{title}`, read by `parsePrivatePageName` in `src/utils/privateStorePath.ts`. The owner part of the name is a username, not a URN. |
| Shared folders | The same parser reads `shared/{folder}/{title}` as the reserved container `shared-folders`. A folder belongs to the organization, not to a person ([shared-folders.md](shared-folders.md)). |
| Categories and keywords | Front matter `system-category`, `user-keywords` and `system-keywords`. Catalog terms are already published as SKOS, a W3C vocabulary for term lists (`src/utils/buildConceptSchemeJsonLd.ts`). |
| People | `IdentityManager` maps usernames to identity URNs (`urn:uuid:…`). |

Pages and files already publish JSON-LD, a standard way to write linked data as JSON. A page view embeds a schema.org `Article`, and asking for `Accept: application/ld+json` returns it alone (`src/utils/buildPageJsonLd.ts`, `src/routes/WikiRoutes.ts`). A file returns its `DigitalDocument` or media record the same way. [docs/schemas.md](../schemas.md) already maps wiki links to schema.org `mentions`, but the published page JSON-LD does not include `mentions` yet, and it shows the author as a display name, not a URN.

So the pieces exist. They are spread across several managers and indexes, each with its own shape, and vault content is kept out of the shared ones.

## Where it would help

- __Permissions.__ [#3461](https://github.com/jwilleke/ngdpbase/issues/3461) asks how a vault page came to use a file in the public pool, and who can read it. That is the question "which pages use this file, and where is each page?". A single list of "page uses file" links answers it directly, and a check can flag any vault page that uses a pool file it should not. [#3466](https://github.com/jwilleke/ngdpbase/issues/3466) removes the cause: every upload names its destination. The graph would help find what is left over.
- __The access view.__ [#1825](https://github.com/jwilleke/ngdpbase/issues/1825) shows a person everything done to their data, and [#3441](https://github.com/jwilleke/ngdpbase/issues/3441) says the owner of a page or file is its author's or creator's URN. With "authored by" and "created by" links stored as URNs, "everything about me" is a walk from the person's URN to what they authored or created, and then to the audit rows about those items.
- __Safe deletes and moves.__ Before deleting, renaming or moving a page or file, list what points at it. `assetReferrers` does this for links today; one relation list would cover links, file uses and ownership in the same way.
- __Formal verification.__ The pilot in [formal-verification.md](formal-verification.md) ([#3488](https://github.com/jwilleke/ngdpbase/issues/3488)) needs a small, written set of relations to state rules over, such as "a file is in the same vault as the pages that use it" or "the owner of a page is its author". A short relation list is that set.

## Ontology: use schema.org

Adopt schema.org rather than invent one. It already names documents, files and people, and the links between them. jwilleke already uses schema.org JSON-LD in [mjs-inventory](https://github.com/jwilleke/mjs-inventory) (Product, Offer, OwnershipInfo) and FHIR in yourPHR, so this keeps one style across his projects. ngdpbase's own JSON-LD is schema.org already. A home-made ontology would become a project of its own.

| ngdpbase | schema.org | Note |
| --- | --- | --- |
| Page | `Article` (a kind of `CreativeWork`) | Already the shipped default. `DigitalDocument` is used for document files, not pages. |
| File | `MediaObject` (`ImageObject`, `VideoObject`, `AudioObject`), or `DigitalDocument` for documents | Already what files return. |
| Person | `Person`, identified by `identifier` = `urn:uuid:…` | The URN identifies the person; a username is display text only. |
| Page author | `author` | The author is the owner. |
| File creator | `creator` | The creator is the owner. |
| Page in a vault or shared folder | `isPartOf` (the reverse is `hasPart`) | Works, but see the gap below. |
| Page links to page | `mentions` | Already the mapping in docs/schemas.md. |
| Page uses file | `mentions` | Same property; the target's type tells a page from a file. |
| Category or keyword | `about`, or `keywords` | docs/schemas.md maps categories to `about`. |
| Same asset elsewhere | `sameAs` | Only if an import or export needs it. |

Gaps, stated honestly:

- __Vaults and shared folders have no schema.org type.__ `isPartOf` pointing at a vault works, but schema.org does not say what a vault is. A small ngdpbase term, such as `ngdp:Vault`, would be needed, or the vault can be left out of the published JSON-LD and kept only in the internal index.
- __"Owner" is not a schema.org link for content.__ schema.org has `OwnershipInfo`, which is about owning a product. Using `author` and `creator` as the owner, as jwilleke decided, avoids a new term.
- __Old records.__ Some file records and unconverted pages still name a username or `Unknown`. The graph must not turn those into a person; they stay unidentified.
- __Add-on and system authors.__ Pages can be authored by `system`, `anonymous` or `addon:<slug>`. These are not people and need their own node kind or no node.

## Options considered

| Option | Cost |
| --- | --- |
| Do nothing | No new work, but each question ("who uses this file?", "what is about me?") keeps its own lookup, and the answers can drift apart. |
| Graph database (for example Neo4j) | A second service to run, back up, restore and secure on every site, including the six local sites. It would hold a copy of vault relations, which must then be protected like the vaults. Too much for a wiki of this size. |
| RDF triple store (a database built for linked data) | Same operating cost as a graph database, plus SPARQL, its query language, which nobody here maintains. Useful only if outside systems need to query the site as linked data. |
| __Describe, publish, index (recommended)__ | A document, extra fields in JSON-LD the site already serves, and one derived index built from data that already exists. No new service. |

## Recommendation

No graph database. Start with three small steps:

1. __Write the model down.__ Extend this paper, or add a section to [docs/schemas.md](../schemas.md), listing the asset types (page, file, person, vault, shared folder) and about six relations: authored by, created by, links to, uses, is in, and about (category or keyword). Each gets its schema.org name.
2. __Publish the relations as JSON-LD.__ Add `mentions` (linked pages and used files), `isPartOf` and the author's URN as `identifier` to the JSON-LD a page or file already returns, behind the same read check that guards it today. A reader only ever gets the relations of an item they may read.
3. __Build a derived index for "who uses this asset".__ One list of relations, rebuilt from pages, file records and front matter at start or on demand, never edited by hand. It extends `assetReferrers` rather than replacing it. It is a cache: if it is lost, it is rebuilt.

Rules the index must keep:

- __Files are assets in their own right.__ A "page uses file" link is a reference, not ownership. An upload is never tied to a page, and its destination is always chosen explicitly ([#3466](https://github.com/jwilleke/ngdpbase/issues/3466)). The graph records where a file is stored, never derives it from a page.
- __Encryption is the site's choice.__ The index is built the same way on encrypted and unencrypted sites. It never needs a key that the site does not have, and on an unencrypted site nothing changes.
- __Vault relations stay in the vault.__ A sealed vault cannot be read without its owner's key, and #1419 already fixed vault titles leaking into shared indexes. So relations of a vault are written only to that vault's own index, beside its page and file indexes (`src/utils/privateStorePath.ts`), sealed when the vault is sealed. The shared index holds public and shared-pool relations only. A query joins in a vault's relations only when the asker has that vault open, and otherwise uses the `assetReferrers` rule: name what the asker may open, count the rest. A link from a vault page to a public file is a vault relation and follows the same rule.
- __Shared folders__ keep their relations in the folder's own index, the same way, and a query includes them only for someone with `shared-folder-read` on that folder.
- __Identities are URNs.__ Every person in the graph is a `urn:uuid:…`. Usernames may appear as display text, never as an identifier or a match.

## Costs and risks

- __Effort.__ Step 1 is about a day. Steps 2 and 3 are each a few days, mostly tests for vault and shared-folder filtering. Rough estimates.
- __Leaks.__ The main risk is a vault relation reaching the shared index or a reader who cannot open the vault. Tests should try exactly that, for sealed and unsealed vaults.
- __Stale index.__ A derived index can fall behind. Rebuild it on the same page-save hooks that update the link graph and `mentions`, and allow a full rebuild.
- __Overlap.__ #707 (deferred) proposes a citation index. If it is revived, it should add citation links to this list rather than start a separate one.

## Open questions for jwilleke

1. Should the author or creator be the owner everywhere, including public pages, files in the shared pool and pages in shared folders?
2. Should vaults and shared folders get a small ngdpbase term in the published JSON-LD, or stay internal to the index?
3. Should the published JSON-LD include the author's URN, or keep showing only the display name as it does today?
4. Is the order right: write the model, then publish JSON-LD, then build the index?
