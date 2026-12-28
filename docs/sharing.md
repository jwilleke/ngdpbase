# Sharing

What a share link is, how the code serves one, the two kinds of link, and what is decided but not yet built.

__This page is the source of truth for all sharing.__ It describes the share machinery as the code has it, read from the code. The manager's own reference, [managers/ShareManager.md](managers/ShareManager.md), points here for everything but its interface.

The law it serves is [security-developer-guide.md](guides/security-developer-guide.md): every security call carries a context (P1), and allow and deny come only from `hasPermission` / `canAccess` (P2). How a decision is made is [access-policies.md](access-policies.md); what a vault is, is [private-stores.md](private-stores.md) and [system-category.md](system-category.md).

## The model

- A __share link__ is a capability token: an unguessable 64-character hex string. Whoever holds the link reads what it covers, without an account, until it expires or is revoked. The token is the grant.
- A link is a __delegation__ by the user who made it, never a copy of their authority. It carries only what they delegated (read-only: `page-read`, `asset-read`), and it stops working the moment they no longer hold that.
- A link is __read-only__. Read-only includes download and print: nothing blocks them, and nothing marks or watermarks them.
- There are __two kinds__ of link, and they share one path. Only a few steps differ; see [The two kinds](#the-two-kinds).

## One path

Every link, whatever its kind, goes through the same code:

- __Issuing.__ `ShareManager` makes a `ShareRecord` (`src/types/Share.ts`): `id` (the management handle), `token`, `scope`, `actions`, `resources` (what the link covers, in the policy resource shape), `createdBy`, `createdAt`, `expiresAt`, `revokedAt` and, when someone other than the maker ended the link, `revokedByManager`. Before it exists, every delegated action is checked against the issuer's live authority through the PDP (`permits`), and `share-create` is written to the audit log. If that record cannot be written, the link is refused.
- __Storing.__ One JSON file per link, `{id}.json`, under `ngdpbase.share.storagedir`. A revoked link keeps its file for the audit trail.
- __Arriving.__ One resolver runs ahead of every `/share/:token…` request (`WikiRoutes.shareResolve`). It rate-limits per token and IP before looking the token up, so probing costs the same as real use. It answers an unknown, expired or revoked token with the same 404, so a link's existence never leaks. It sets `X-Robots-Tag: noindex`. It then replaces the request's identity with the link's subject (`ShareManager.subjectFor`): an anonymous subject carrying `viaShare`, meaning the link's id, issuer, actions, resources and expiry. A signed-in visitor's own session is not consulted on this path.
- __Deciding.__ There is no second evaluator. The handlers hand off to the doors the content's own URLs use, and those doors ask the evaluator as they would for anyone:
  - `PolicyDecisionPoint.ceiling` applies the link first, before every other rule. The action must be one it delegates, it must not have expired, it must cover the resource, and the issuer must still hold the action, resolved live.
  - Then the page's own rules apply, as for any anonymous visitor: the vault rule, author-lock, audience.
  - Only then does the link stand in for global policy.
  - `shareCoversPage` is the one coverage rule both page doors use: the decider and the list filter.
- __Revoking.__ `ShareManager.revoke(id, subject, { asManager })` writes `share-revoke` first, then marks the record. The next request through the link gets the 404. It takes the request's own subject, so a token or proxy that clicked is named in the audit row beside the user it acted for.
- __Who may revoke what.__ The person who made a link can always revoke it at their own session, on both revoke routes, with no `share-revoke` check on a tag link and no `profile-manage` check on a private-area link. Both routes read the record and compare its maker before any permission is asked. A token, proxy or share acting for the maker keeps its ceiling: it needs `share-revoke` on `POST /shares/:id/revoke` and `profile-manage` on `POST /my/vaults/links/:id/revoke`. A token or proxy needs no private-area check to revoke, because revoking reads no page.
- __The Shared links page.__ `GET /my/shares` lists the user's own links of both kinds, built by one row function (`sharedLinkRows`) that the Profile card also counts with. It hides links of a kind the user may no longer make, and shows a link a manager revoked as "Page not available (404)". `GET /shares` only redirects now: `?keyword=X` to the Share... choice with the tag chosen, and a bare `GET /shares` to `/my/shares?view=all` for a holder of `share-manage-all` and to `/my/shares` for everyone else.
- __The Share... chooser.__ The page's __Share...__ card offers __Everything with a tag__ and __Pages in a private area__; each opens its form on the same page (`?share=tag&tag=X`, `?share=vault&page=P`). The private-area forms post to `POST /my/shares/vault-links` and `POST /my/shares/:id/extend`; the old `POST /my/vaults/links` and `/my/vaults/links/:id/extend` answer `307` to them, and `GET /my/vaults/links?page=P` redirects to the chooser. A bare `GET /my/vaults/links` still lists the visits. The page menu, the media tag page and the Private pages list all open the chooser.
- __Revoking another user's link.__ The route decides who may. A holder of `share-manage-all` ("See and revoke everyone's shared links", held by administrators through the policy `admin-share-manage-all`) may see and revoke every user's links; it needs no fresh sign-in, and it is not governed by the "admins can enter private areas" setting, because revoking shows no page. Both revoke routes check `share-manage-all` alone for another user's link, with no `share-revoke`, no `profile-manage` and no `admin-system`: `POST /shares/:id/revoke` answers 403 to anyone else, and `POST /my/vaults/links/:id/revoke` answers 404, as it always did for a link that is not yours. They pass `asManager: true` when the person who clicked did not make the link. The manager then records `byManager: true` in the `share-revoke` audit metadata and sets `revokedByManager` on the stored record. The flag names nobody. No second audit event exists: the revoke is still `share-revoke`. A revoke by the maker, or by a token or proxy acting for them, never carries the flag. The audit row names the manager as the actor and the owner as `createdBy`; the owner's list then shows the link as "Page not available (404)".
- __The all-users view.__ `GET /my/shares?view=all`, for a holder of `share-manage-all` (anyone else asking for it gets their own list), lists every user's links of both kinds with a __Made by__ column. It shows the area name and the count of pages, never page titles, and it shows no address, label or token for another user's link and reads no page, so it works with the "admins can enter private areas" setting off. Opening it writes no audit entry; only a revoke does. A manager's Revoke on another user's row asks first, naming the owner and saying the owner's list will show the link as "Page not available (404)". The administrator dashboard's __Manage shared links__ card opens this view. The old all-shares page (`views/shares.ejs`) is gone.

`WikiRoutes.shareDoors.test.ts` holds statically that no `/share/*` handler makes an access decision of its own.

## The two kinds

| | Keyword link | Vault link |
|---|---|---|
| Covers | Public pages and media carrying a keyword | Chosen pages of one vault, or the whole vault |
| Scope | `{ kind: 'keyword', keyword }` | `{ kind: 'vault', owner, vault, pages }`, where `pages` is a list of page uuids, or `null` for the whole vault |
| Resources | `keyword:{keyword}` on `page` and `media` | `vault:{owner}/{vault}`, or one `vault-page:{owner}/{vault}/{uuid}` per page |
| A page is covered by | its `user-keywords` | its uuid, or being in the vault. A whole-vault link covers pages added while it is live |
| Never covered | `owner-only` content, private pages, pages with `audience` or `access` | anything outside the named vault, and every page's earlier versions |
| Issued by | `ShareManager.issue`, behind `share-create` (shipped to admin and editor; the person who made a link revokes it with no permission, and `share-revoke` applies to a token or proxy acting for them) | `ShareManager.issueVaultShare`: the vault's owner only, whatever their role. `issue()` refuses a vault scope |
| Lifetime | 24 hours, 7 days, 30 days, or until revoked | The owner's choice, up to the vault's maximum. Never unlimited |
| Extending | not offered | By the issuer, 1 to 24 hours at a time, past the maximum |
| Files | `/share/{token}/file/:id` and `/thumb/:id`: the media doors | `/share/{token}/attachment/:id`: `AttachmentManager.getVaultShareAttachment`. It serves only files that a covered current page uses, from the linked vault. A shared page's `/attachments/…` URLs are rewritten to it |
| Visits in the audit log | batched `share-access` counts, one row per link per 5 minutes | one `share-access` record per page, file or list opened, naming the page by uuid, never by title |
| Managed at | `/my/shares`: own links of both kinds, and every user's for a holder of `share-manage-all` at `/my/shares?view=all`; `/shares` redirects there | `/my/vaults/links`: the owner only. A holder of `share-manage-all` revokes one from the all-users view, and sees no page in it |

### Vault links

The data in a vault is always the user's, so sharing it is the owner's decision alone (operator, 2026-09-29; every decision is recorded on [#1388](https://github.com/jwilleke/ngdpbase/issues/1388)).

- __The vault rule lets a link in.__ `mayActInPrivateContainer` (`src/utils/privateStoreAccess.ts`) admits a link only when its issuer is the vault's owner, the caller names a vault, and the link names that vault. A question about the owner's container as a whole never admits a link: their list of vaults, their trash, their takeout.
- __The permission.__ Making a vault link is `share-create` and extending one is `share-extend` (#1638), asked inside that vault (`ShareManager.permitsInScope` → `permitsInVault`), so the `vault-owner` role grants it; each action the link delegates (`page-read`, `asset-read`) must likewise be held in the vault. Revoking a link needs only ownership: it takes access away ([#1539](https://github.com/jwilleke/ngdpbase/issues/1539)).
- __Lifetime.__ The maximum is the `shareMaxDays` of the vault's system-category, read by `ValidationManager.getShareMaxDays`. It is 15 days on `general`, `journal` and `capture`, and 15 days where an entry sets none. It is the only say the system-category's `owner` has in sharing, and it limits a link only when the link is made. The owner can choose less, revoke sooner, or extend (`ShareManager.extend`, audited as `share-extend` before the change).
- __What the recipient sees.__ The link's page list: the vault's current pages, or the chosen ones, listed by `PageManager.listVaultPages` and filtered by the page door. Each page is shown read-only, with the files it uses. They see no history and no search. A file that no covered page uses is not shared, including a copy left behind by a vault move.
- __For the owner.__ __Share this page…__ in a private page's menu opens the Shared links page at `/my/shares` with that page's vault and the page ticked. Under __Share...__ the page offers both kinds of link. Choosing __Pages in a private area__ shows what a link does (who can open it, that it is read-only, its lifetime and extension, how to revoke it, and what an encrypted vault's link needs) above the forms ([#2245](https://github.com/jwilleke/ngdpbase/issues/2245)). The same page lists the owner's links with the full address and a Copy button for each, except a link to an encrypted vault, whose key is shown only once when it is made. Making, extending and revoking a private-area link all return to this page. `/my/vaults/links` stays as the list with each link's visits, and it extends links too. That text restates the rules in this section, so a change to them changes `views/_vault-link-explanation.ejs` too.
- __Label and visits__ (from yourphr#462). The owner may give a link a label, such as "For Dr Smith, October", shown only to them and never logged or audited. Each link keeps its last 100 visits (when, and which page, file or list) and a count, on its own record, and `/my/vaults/links` shows them. The audit trail keeps the full record of every visit. `ShareManager.test.ts` holds that a link's token never appears in a log line or an audit record.

## Decided, not yet built

- __Encrypted vaults__ ([#1388](https://github.com/jwilleke/ngdpbase/issues/1388), the next slice). Today a link to an encrypted vault opens nothing, because it carries no key. The agreed design keeps the key away from the server entirely, as SMART Health Links do (operator, 2026-09-30, from yourphr#462):
  - A link to an encrypted vault is `https://site/share/<id>#<key>`. Browsers never send the part after `#`, so the server sees only the id; the key is never in a request, a log or a proxy.
  - Each such link has its own key pair. The server keeps the public half; the private half is the part after `#`.
  - The server prepares each covered page, and the files it uses, and locks them for the link's public key: when the link is made, and whenever a covered page is saved while the owner's vault is unlocked. A whole-vault link also gets new pages that way. Each link has its own locked copies.
  - The recipient's viewer fetches the locked copies, opens them in the browser with the private key, and shows each page isolated in a frame; download and print work there.
  - Revoking or expiry deletes everything locked for that link.
  - Accepted: the recipient needs JavaScript; a change made while the owner's vault is locked reaches the link at the owner's next save; content computed when a page is shown is frozen when it is prepared; storage grows with one copy per link.
  - A key per page and per file was built and dropped ([#1530](https://github.com/jwilleke/ngdpbase/pull/1530)): links do not need it, and carrying it would give a permanent key to the page's file on disk and in backups, which outlives revoking.
- __The token on disk.__ The record stores the token itself. From slice 3 the record keeps a fingerprint instead.

## Abuse controls and audit

- An unknown, expired or revoked token gets the same 404, byte for byte, and so does a page or file the link does not cover. A link's existence never leaks.
- Every `/share/*` response carries `X-Robots-Tag: noindex`, and the share views set the `robots` meta tag too.
- __Rate limit:__ 600 requests per token and IP in 10 minutes, applied before the token is looked up (`shareRateLimiter` in `WikiRoutes`, a constant). One album view costs a request per thumbnail, so a large album uses the budget quickly. Behind a reverse proxy or tunnel, every visitor shares one bucket per token until the trust-proxy work lands ([#861](https://github.com/jwilleke/ngdpbase/issues/861)).
- __Audit events:__ `share-create`, `share-extend` and `share-revoke` are written before the link changes, and refuse the change if they cannot be written. `share-access` is batched for keyword links and one record per visit for vault links (see [The two kinds](#the-two-kinds)). Every refusal on a link visit is an `authorization-deny` record carrying `viaShareId` and `viaShareIssuer`, so the trail reads "anonymous, through a link issued by …". Each event's failure rule is set under `ngdpbase.audit.events`.
- A link is resolved live on every request: revoking it, or changing what it covers, takes effect at once. Nothing is cached per token.
- Links are per instance: a token made on one instance covers only that instance's content.
- Deleting a link's JSON file by hand removes it entirely, from the list and the trail. Revoke it instead, which keeps the record.

## Configuration

| Key | Default | Holds |
|---|---|---|
| `ngdpbase.share.enabled` | `true` | The master switch. When `false`, every `/share/*`, `/shares` and `/my/vaults/links` route answers 404, and no link is issued |
| `ngdpbase.share.storagedir` | `${FAST_STORAGE}/shares` | One JSON file per link |
| `ngdpbase.system-category.{entry}.shareMaxDays` | `15` | The longest a new link to that system-category's vault may last |
| `ngdpbase.share.public-base-url` | empty | The address links are made and shown with, when it differs from the site's own ([#2117](https://github.com/jwilleke/ngdpbase/issues/2117)). An absolute `http` or `https` URL with no path. Read on every link shown |

### Where links point

`ShareManager.linkBaseUrl` decides the address of every link: the `/my/shares` page, where each of your own links shows its address and a Copy button, the `/my/vaults/links` list, and the link to an encrypted vault that the owner's browser builds (the form's `data-base-url`). In order:

- `ngdpbase.share.public-base-url`, when it is set and valid.
- `ngdpbase.application.base-url`.
- The request's own origin.

An invalid public base URL (not absolute, not `http`/`https`, with a path, query, fragment or credentials) is ignored, and startup logs an error naming it. The address chosen must resolve and route for recipients, or every link made is dead.

### Reaching links from outside

A site whose own address is private, a LAN name, is shared through a tunnel or proxy that carries only `/share/…` and answers 404 to everything else. [#860](https://github.com/jwilleke/ngdpbase/issues/860) set this up with a Cloudflare Tunnel; [#2117](https://github.com/jwilleke/ngdpbase/issues/2117) made it work with a site that serves HTTPS itself.

- Set `ngdpbase.share.public-base-url` to the tunnel's address, such as `https://share.example.com`. Links are then made with it, and the site's own base URL stays as it is.
- Everything a share view loads from the site is under `/share/`: the pages, files, thumbnails and locked copies under `/share/{token}/…`, and the viewer for a link to an encrypted vault at `/share/_assets/share-viewer.js` (from `public/share/_assets/`). `_assets` is never a token: a miss under it is a plain 404 that never reaches the resolver or its rate limit. Styles and fonts come from public CDNs.
- When the site terminates TLS itself ([#1153](https://github.com/jwilleke/ngdpbase/issues/1153)), the tunnel must connect to it over https. A plain-http request on the TLS port is redirected to `ngdpbase.application.base-url` ([#1163](https://github.com/jwilleke/ngdpbase/issues/1163)), so a tunnel connecting over http sends every visitor to the private address. Startup warns once when a public base URL is set and the site serves HTTPS itself. It cannot see the tunnel.

A `cloudflared` ingress for a site that serves HTTPS on port 3000, whose base URL host is `site.lan.example.com`:

```yaml
ingress:
  - hostname: share.example.com
    path: ^/share($|/.*)
    service: https://localhost:3000
    originRequest:
      originServerName: site.lan.example.com
  - service: http_status:404
```

`originServerName` makes `cloudflared` check the site's certificate against the base URL host it was issued for. `noTLSVerify: true` also works, but checks nothing. A site that serves plain HTTP keeps `service: http://localhost:3000`.

## Known gaps

- A shared page's rendered content can point at addresses outside `/share/`: links to other pages (`/view/…`), and the `/attachments/…` pictures and files of a page shared by a keyword link. Behind a tunnel that carries only `/share/…` these answer 404 at the tunnel. A vault-link page's `/attachments/…` addresses are rewritten to `/share/{token}/attachment/…`; a keyword-link page's are not.

## Where it lives

| What | Where |
|---|---|
| Records, issuing, extending, revoking, scope resolution, visit records | `src/managers/ShareManager.ts` |
| Scopes, resources, coverage rules (`shareCoversPage`, `shareNamesVault`, `vaultOfShare`) | `src/types/Share.ts` |
| The vault rule | `src/utils/privateStoreAccess.ts` |
| The link as a ceiling | `PolicyDecisionPoint.ceiling`; `PolicyInformationPoint` (page decider and list filter) |
| Files through a vault link | `AttachmentManager.getVaultShareAttachment` |
| The recipient's routes, `/my/shares`, `/shares`, `/my/vaults/links` | `src/routes/WikiRoutes.ts` (`shareResolve`, `shareAlbum`, `sharePage`, `shareAttachment`, `mySharesPage`, `sharesList` (a redirect), `myVaultLinksPage`) |
| Where links point | `ShareManager.linkBaseUrl`, `ShareManager.publicOriginTlsWarning` (logged at startup by `src/app.ts`) |
| Views | `views/share-album.ejs`, `views/share-page.ejs`, `views/share-locked.ejs`, `views/my-shares.ejs`, `views/my-vault-links.ejs` |
| The encrypted-vault viewer | `public/share/_assets/share-viewer.js`, served at `/share/_assets/share-viewer.js` |

## History

Keyword links were planned and built under epic [#842](https://github.com/jwilleke/ngdpbase/issues/842) (2026-07), delegation and the ceiling under [#1222](https://github.com/jwilleke/ngdpbase/issues/1222)–[#1225](https://github.com/jwilleke/ngdpbase/issues/1225), and vault links under [#1388](https://github.com/jwilleke/ngdpbase/issues/1388). The planning document and the admin reference that described keyword links were folded into this page and removed (operator, 2026-09-30).
