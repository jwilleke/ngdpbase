---
name: Security developer guide
description: How to write a route, manager method or addon that authorizes correctly — context forwarded, allow and deny from hasPermission or canAccess, permissions and policies as configuration, and the checks that fail
dateModified: 2026-12-06
category: guides
relatedModules: [UserManager, PolicyEvaluator, PolicyInformationPoint, WikiContext, ApiContext]
---

# Security developer guide

What a developer has to do so that a new route, manager method or addon authorizes the way this codebase requires. The principles are [P1](#p1--every-security-relevant-call-carries-a-context) and [P2](#p2--allow-and-deny-are-permissions-not-authentication-or-roles) in [Security posture: principles and decisions](#security-posture-principles-and-decisions) below; this guide is the single source of truth for them (#1850).

## Two questions, two doors

| Question | Ask | What it knows |
| --- | --- | --- |
| May this subject perform this kind of action at all? | `wikiContext.hasPermission('page-delete')` / `ctx.requirePermission('admin-system')` | The subject, the action, the policies, deny policies, an inactive account, the agent-token scope ceiling |
| May they do it on this page? | `wikiContext.canAccess('edit', pageName)` | All of the above plus the page's own access markup, audience and private flags, and ACL frontmatter. Resource attributes beat global policy |
| May they read this page — its content, its history? | Nothing: read it through the page door, `pageManager.readPage(id, ctx)` or `readVersionHistory` / `readVersion` / `readVersionDiff` | The door decides `page-read` itself before it reads anything, and answers a refusal instead of the page. A route answers a refusal with 404. `npm run lint:page-door` fails a route that reads past it ([#1622](https://github.com/jwilleke/ngdpbase/issues/1622)); the methods are in [PageManager.md](../managers/PageManager.md) |
| Does the subject hold the permission, to show a control? | `wikiContext.holdsPermission('config-manage')` / `pdp.holds(subject, action)` | Policy alone, without the step-up freshness rule ([#1635](https://github.com/jwilleke/ngdpbase/issues/1635)). For affordances only — acting on the control asks `hasPermission`, which applies step-up. A door never asks this. |
| Would the page door allow it, to show a control or a block for a page — the Edit button, `<wiki:If hasPermission:edit>`? | `policyInformationPoint.pageAffordance(wikiContext, 'edit')`, or `wikiContext.mayShow('edit')` from a context (`<wiki:If test="hasPermission:x">`); for another page, `pageAffordanceFor(subject, pageName, 'edit')` (the journal entry view's Edit link), or `pageManager.mayShowPage(id, ctx)` for whether a reader may see a page at all (`<wiki:If test="exists:Page">`) | The page door's own evaluator, so it agrees with `canAccess` / `checkPagePermissionWithContext` / `canUserAccessPage` on allow and deny. Records nothing — no `authorization-deny`, no info log line ([#1668](https://github.com/jwilleke/ngdpbase/issues/1668)). For affordances only; acting on the control (`GET /edit`, `POST /save`) asks the door. A door never asks this. |
| May they do this kind of action to this page — create it, write it? | `wikiContext.hasPermissionOn('page-create', pageName)` | The capability, asked about the page itself. For a vault page: the owner only (the container rule), then the capability with the page's `vault`, so `vault-owner` decides and a site-wide role does not reach in ([#1539](https://github.com/jwilleke/ngdpbase/issues/1539)). A route that writes an existing page also asks the page door (`WikiRoutes.writeRefusal`), as the editor does ([#1542](https://github.com/jwilleke/ngdpbase/issues/1542)). Either is an early refusal: `savePage` and `deletePage` decide the write themselves ([#1815](https://github.com/jwilleke/ngdpbase/issues/1815)) |
| May they act on this add-on record, or list those records? | `host.access.decide(ctx, { action, resource })` / `host.access.list`, or `PolicyDecisionPoint.decideOwnedRecord` / `decideOwnedList` | The add-on's manager is the enforcement point ([#1823](https://github.com/jwilleke/ngdpbase/issues/1823)). It reads `owner` from the stored row and passes that; the type must start with the add-on's slug. A type that declares `owner` (an identity @id) is allowed only for that owner — under a proxy grant, the person represented — and a role does not bypass it. A type with no `owner` is policy alone. A deny written for the capability (on `page *`, or with no resources) refuses a type allow as well, and a type's `*` covers an id starting with `.`; an empty id, `.`, `..`, or one containing `/` or a line break, throws. A share visitor is refused every record: a share delegates pages and assets. `owner`, when declared, must be exactly `{ "type": "identity" }`; any other declaration, in the add-on's file or the site's own configuration, stops the site at start. A list allow carries a filter (`owner` equals the subject's @id, or none), which the manager binds; a list denial is a denial, not zero rows. Missing data throws `OwnedRecordError`. Hand a deny to `enforceDeny` with the resource so the refusal is audited. |

Nothing else is an allow or a deny:

- `isAuthenticated` classifies a refusal, 401 for an anonymous subject and 403 for an authenticated one, after policy has refused. It never decides.
- A refusal is shaped in one place, `ApiContext.enforceDeny(permission, decision)` ([#1431](https://github.com/jwilleke/ngdpbase/issues/1431)): 401 or 403 as above, and for a step-up deny (`reason` `STEP_UP_REASON`, the one reason a PEP may read) the `reauth` answer from `AuthManager.askForFreshSignIn`, which records the prompt and never offers a delegated credential a `reauth`. `requirePermission` refuses through it; a manager that asks `pdp.decide` itself hands a deny to it. Never build the refusal yourself. When the caller passes the resource, it records the refusal as `authorization-deny` with the stored owner (decided 2026-10-17, [#1823](https://github.com/jwilleke/ngdpbase/issues/1823)). A capability refusal with no resource is still unrecorded ([#1825](https://github.com/jwilleke/ngdpbase/issues/1825)).
- __About yourself, or about someone else.__ Only a user acts; a contact never does (terms as in the [glossary](../GLOSSARY.md#identities)). An action by a user on their own profile and records is checked against `profile-manage`, which every user holds; the same action on anyone else's is checked against that resource's own permission (`identity-read` / `identity-manage` for an identity record, `admin-system` for another's audit entries, `user-edit` for another's account). Built this way: `/profile`, an add-on's profile section, `AuditManager` (own entries), `AuthManager` (own credentials), and identity records (`requireRecordAccess` in `src/utils/contactAccess.ts`: `IdentityManager`'s lookups and `update`, and the role reads that go through them; operator, 2026-10-23, [#2018](https://github.com/jwilleke/ngdpbase/issues/2018)). Never decide "self" from a role name; compare the context's username with the record's.
- `RoleManager.hasRole(ctx, username, roleName)` is a lookup about a named account, the same shape as `PolicyDecisionPoint.userHoldsPermission`, asked with the caller's context like every lookup ([#2018](https://github.com/jwilleke/ngdpbase/issues/2018)). It is never this request's authority: a role name skips the policy evaluator, deny policies and the token ceiling. `ApiContext.requireRole` is gone for that reason. `UserManager` has no `hasRole`.
- __A policy subject is a role, a scheduled job, any signed-in user, or anyone.__ A decision matches `role` subjects, `{ "type": "job", "value": "<job id>" }` ([#1999](https://github.com/jwilleke/ngdpbase/issues/1999)), `{ "type": "authenticated" }` and `{ "type": "anyone" }` ([#2261](https://github.com/jwilleke/ngdpbase/issues/2261)), the four in `SUBJECT_MATCHERS` (`src/managers/PolicyEvaluator.ts`); `PolicyValidator` accepts those four and refuses any other type (`user` and the rest), which would match nobody and grant nothing. `authenticated` and `anyone` take no `value`. `authenticated` is a signed-in account or its agent token, never a share visitor or a job; `anyone` is everyone, anonymous and admin included, so a deny for it refuses admin. Both widen who a policy reaches beyond the roles: a grant to them needs a security review. To grant the users of a role catalogue, name the role every account is given (`ngdpbase.user.account-roles`, shipped `vault-owner`), as core's `signed-in-self-service` does, and only for a permission over the signed-in person's own data or one every account may hold; records about a unit, a household or another person go to the roles that identify the relationship. See the [add-ons guide](addons-developer-guide.md#permissions).
- Who holds a permission, such as the administrators a notice goes to, is `PolicyDecisionPoint.usersHolding(action)` (`'admin-system'`), each account asked through `userHoldsPermission`; never a list of role names. Null means there is no UserManager to ask; treat it, and an empty list, as nobody to tell, and log only, since an empty `targetUsers` means every user ([#1813](https://github.com/jwilleke/ngdpbase/issues/1813)). A notice for administrators is never built by hand: call `NotificationManager.notifyAdmins({ level, title, message })`, which asks `usersHolding('admin-system')`, sets the `system` type and `targetUsers`, and, with nobody to tell, creates nothing and logs only ([#2040](https://github.com/jwilleke/ngdpbase/issues/2040)). A test (`NotificationManager.adminNoticesGuard.test.ts`) fails when any source file creates a `type: 'system'` notification with no `targetUsers`. Email escalation of a notice goes to the same people: active holders of `admin-system` with an address, from `usersHolding('admin-system')`. There is no recipient-role setting ([#2196](https://github.com/jwilleke/ngdpbase/issues/2196)).
- __Who may decide a request for review is a permission__ ([#2072](https://github.com/jwilleke/ngdpbase/issues/2072)). A request names its `decidePermission`; `RequestManager` lists a request only to a caller the PDP permits it to (`permits`), decides with `pdp.decide` (so step-up applies), notifies `usersHolding(decidePermission)`, and runs the add-on's handler with the decider's context, never a system context. Filing asks no permission (only add-on code reaches it, for a handler it registered under its own slug); a route that lets users file asks its own permission first, as forms asks `form-submit`. A refusal is `ReviewRefusedError` with the decision; `/reviews` answers it as any page route does ([RequestManager](../managers/RequestManager.md)).
- __The Executive Hub is a permission too__ ([#2093](https://github.com/jwilleke/ngdpbase/issues/2093)). `/executive` asks `executive-read`, which the shipped `executive-permissions` policy delegates to the `executive` role alone. Its shipped policies delegate reading what the organization keeps (pages, files, media, accounts and identity records, every shared folder) and `shared-folder-file` on `shared/executive` alone, so its holders add, edit and delete in the Executive shared folder and write nothing else ([Roles, permissions and policies](#roles-permissions-and-policies)). Its one other action, deciding requests for the board, comes from the decide permissions add-ons grant to `executive` in their own policies, decided by `RequestManager` as above. An add-on's hub card names its own read permission and is shown only to a viewer the PDP permits it (`AddonsManager.executiveCardsFor`). A user's own vaults stay closed to the role by the vault container rule, not by anything the hub does.
- A grant keeps the sign-in level of whoever made it ([#2261](https://github.com/jwilleke/ngdpbase/issues/2261)): `AgentTokenManager.mint` stores `aal` on the token and `jobContextFromRequest` stores `aal` on the job context, both read from the subject with `effectiveAal` and never from an argument, so they cannot exceed the granting session's. Do not build either from parts; a grant with no level has no `subject:aal`.
- A proxy ([#1762](https://github.com/jwilleke/ngdpbase/issues/1762)) is a subject carrying `viaProxy`: the user represented in `username` and `roles`, the actor and grant in the claim. Forward it like `viaToken`; never decide on `ctx.username === owner` without `mayActInPrivateContainer`, because a proxy's username is the owner's. A proxy reaches the owner's encrypted vaults only through `dekFor` / `unlockedStoreIdsFor`, from the key copy the owner sealed to the proxy (slice 5); never hand a proxy subject `kekFor`, a `privateStoreHandle` or the owner's key bag, and never log or record a key, a copy or a user's private key. A job carries no key of any kind: a job enqueued under a proxy keeps the claim (the actor, the grant, its scopes) but never its `keyHandle`. `jobContextFromRequest` drops it, `BackgroundJobManager` strips it from every context it stores or hands a job (`withoutKeyHandle`), so no run record holds one, and `copyFor` refuses a job context; encrypted-store work for a proxy happens in the request ([#2047](https://github.com/jwilleke/ngdpbase/issues/2047)). The ceiling is the PDP's (grant ∩ the user represented ∩ the actor, re-read live), and a check that a subject is delegated before asking it is `carriesCeiling`, which includes the proxy. A record of what a proxy did names both users: build its "who" with `actorOf(ctx)` (or forward `viaProxy` to a content builder), never `user: ctx.username`, which would record the user represented as having done it (`npm run lint:audit-attribution`). Never build a proxy subject anywhere but `AuthManager.subjectActingFor`, which the session middleware calls on every request with the live grant; a route that needs the signed-in user rather than the subject reads `viaProxy.actor`. A door that takes a caller for a decision takes the subject, never its username: under a proxy the username is the user represented, and `userHoldsPermission(username, …)` would decide with their roles unbounded (the audit queries take the subject for this reason). A credential made under a proxy grant (an agent token, an approved device) belongs to the user represented, records the proxy and the grant (`approvedBy`, `proxyGrantId`), is checked against the live grant at every use, and is revoked when the grant ends (slice 6); never mint or approve one for a proxy subject without asking the PDP with that subject, which bounds it by the grant and by both users.
- A role name in code, `roles.includes('admin')`, is the same defect when it is the allow. The static test `src/routes/__tests__/WikiRoutes.permissionGates.test.ts` keeps `hasRole(` out of `src/routes/WikiRoutes.ts`. The one `updates.roles.includes('admin')` there validates submitted form data (an external account cannot be given the admin role); it is not an authorization decision.

## A door records, an affordance does not

A door is a check made before the action is performed or the content is served on its answer. Every door decision is written to the application log, and a refusal becomes an `authorization-deny` audit record with the subject's `user` and the request's `ipAddress`. An allow is not an audit record of its own: the enforcement point records the action it then carries out ([Who records what](audit-developer-guide.md#who-records-what)). An affordance only decides whether to show a button, link or menu item; it is not an attempt, so it is never recorded. Asking a door to decide an affordance writes a denial for every visitor who cannot act — the view's Edit button did this for every anonymous view until [#1668](https://github.com/jwilleke/ngdpbase/issues/1668). Page markup that hides a block is an affordance too: `<wiki:If test="hasPermission:edit">` asks `mayShow`, and `<wiki:If test="exists:Page">` asks `mayShowPage`, so a hidden block writes nothing. `<wiki:Include>` serves the other page's content, so it reads through the door (`readPage`) and a refusal is recorded; `resaveForKeywordChange` writes a page, so it asks `canAccess`. When it is unclear which a call is, it is a door.

The application log names a private page by its uuid, never by its title; its audit record keeps the page's name ([#2178](https://github.com/jwilleke/ngdpbase/issues/2178)). How a log line names a page: [storage-developer-guide.md](storage-developer-guide.md).

## Every page a viewer is shown goes through the page-list door

A page that reaches a viewer in a list, a search hit, a count, a suggestion, a feed or a plugin's output is decided by `PolicyInformationPoint`, the decision `/view` makes, never by the index it came from. Two doors, one evaluator:

- `pageManager.listPagesFor(subject, action)` when the list is "every page this reader may see";
- `pageManager.filterPagesFor(subject, names, action)` when something else found the names — a search index, a keyword lookup, a category query ([#1962](https://github.com/jwilleke/ngdpbase/issues/1962)).

Rules:

- An index decides nothing. The search index, Elasticsearch and the page index know words and metadata, not who may read them; their own private-page checks may narrow, never decide.
- Decide before you limit. Filter, then count, slice and page, so a total, `hasMore` or a page number never counts a hidden page. `SearchManager` over-fetches for this, bounded by `ngdpbase.search.access-filter.max-candidates`.
- Batch, never one door call per row: both doors decide a whole list against policy compiled once, with no log line or audit record per page.
- Search through `searchWithContext` / `advancedSearchWithContext` with the request's context, never `search` / `advancedSearch`, which know no reader. A plugin passes its render context; its output is cached per viewer.
- No door means nothing listed: without `PolicyInformationPoint` both doors return nothing, never the unfiltered list.

## A page's audience covers every action; administrators are its one exception

A page's frontmatter `audience` restricts reading and writing alike: someone it leaves out is refused the view, lists and search, the editor, the raw editor, a save, a rename and a delete (operator, 2026-10-23, [#1964](https://github.com/jwilleke/ngdpbase/issues/1964)). The rule is one function, `decideFrontmatterAccess` in `src/utils/frontmatterAccess.ts`, run by `PolicyInformationPoint.walkPageTiers` for every page decision — view, edit, lists and search.

__An audience is for a one-off page, never a lock on a group of pages__ (operator, 2026-10-29, [#2094](https://github.com/jwilleke/ngdpbase/issues/2094)). A single page shared with a few users or roles takes an `audience`. A group of pages is never locked by listing role names on each: an add-on's screens are gated by the permission their data asks for (the manager checks the viewer's context), so a new role reaches them through a grant, with no page edits on any site; filed documents for a group go in a shared folder that opens by permission ([shared-folders.md](../planning/shared-folders.md)). An add-on does not seed pages with `audience` lists.

Rules:

- The exception is a permission, `admin-system`, asked of the PDP (`subjectMayDo(engine, subject, 'admin-system')`), never `roles.includes('admin')`. It is asked only when an audience leaves the subject out, and once per list.
- Vaults are decided by their container ([A vault is its owner's](#a-vault-is-its-owners-an-administrator-may-enter-one-that-is-not-encrypted)); the audience exception never reaches into a vault.
- A write meets the audience at `PageManager`'s write door too: `savePage`, `deletePage` and `getRawPageContent` ask `PolicyInformationPoint.audienceAdmits(subject, metadata)` with the caller's context and throw `PageAudienceRefusedError`, which a route answers with 403. `savePage` and `deletePage` then make the whole write decision themselves ([PageManager decides every page write](#pagemanager-decides-every-page-write)).
- __A user in an `audience` list is named by identity `@id`__ ([#2097](https://github.com/jwilleke/ngdpbase/issues/2097)): `PageManager.savePage` stores a user entry as the @id (`IdentityManager.storedReferenceOf`), and the start-up pass converts existing ones (a name with no account becomes `orphan:<name>`; roles, the pseudo-roles `All`/`Authenticated`/`Anonymous`/`Asserted` and `addon:`/`job:` entries are kept; a name that is both a role and a username stays the role; with no role catalogue nothing is converted). The subject's principals are its roles, its username and its @id (`PolicyInformationPoint.matchableNow` and `principalsOf`; `PageManager.getRecentChanges`/`getPagesSharedWith` for the provider listings), so a converted entry and one not yet converted both match, and an orphan matches nobody. A list filter never compares an access entry with a username alone.
- A job's subject (`resolveRolesNow`) is matched against the roles its principal holds now, by every page question: the page door (`canUserAccessPage`, `pageAffordanceFor`), the list (`filterAccessiblePages`, for its audience and its global policy alike) and the write door (`audienceAdmits`), all through `PolicyInformationPoint.resolveSubjectNow`, the lookup the PDP uses ([#2022](https://github.com/jwilleke/ngdpbase/issues/2022)). The system principal holds `admin-system` by default (`ngdpbase.system.roles`).
- __A scheduled run acts as its job__ ([#1999](https://github.com/jwilleke/ngdpbase/issues/1999), operator 2026-10-22). `BackgroundJobManager` gives a scheduled slot's context `job: <id>` beside the system principal. When a policy in force names that job (`PolicyDecisionPoint.namesJob`), `PolicyInformationPoint.resolveSubjectNow` resolves the subject to `job:<id>` with no roles, so the run holds exactly what the job's policies grant; when none does, it keeps the system principal's roles, as before. Only the system principal's context can act as a job: a request's context carrying `job` decides with that user's own roles. A run started by hand (Run now, a rerun) acts as the admin who started it, with their permissions, so an admin who lacks what the job needs is refused. An add-on's policy may name only its own jobs (`<slug>.<job>`); one naming another's refuses the add-on.

## PageManager decides every page write

`PageManager.savePage` and `PageManager.deletePage` are the one way to create, change or delete a page, and the write decision is made there, whatever route, manager, job or add-on called them (operator, 2026-11-04, [#1815](https://github.com/jwilleke/ngdpbase/issues/1815)). Roles never decide it: permissions do, granted through policy, and a page's `audience` may narrow them. A refusal throws `PageWriteRefusedError` (`action` is the permission refused) and nothing is written; a route answers it with 403.

- __An existing page__ is edited or deleted only when the page decision allows it: `PolicyInformationPoint.canUserAccessPage(ctx, name, 'edit' | 'delete', metadata)`, the evaluator `canAccess` uses, so the delegation ceilings, the vault container rule, author-lock, the page's own rules and policy all count.
- __A page arriving where it is not now__, a new page or a move into or out of a vault, also needs `page-create` there: in a vault, the container rule and then the permission with the vault (`permitsInVault`; a shared folder by `shared-folder-file`); a public page, `page-create` asked of the PDP about the page. Where it goes is read from the page's own `private` / `store` frontmatter, the rule the provider places it by; no route passes the vault in.
- A route may still ask first, for a friendly refusal (`canAccess`, `hasPermissionOn`, `writeRefusal`); the door's decision is the one that counts.
- __System writes are decided too.__ A boot, scheduled or system job acts as its own context and holds what policy grants it: the system principal's roles are `ngdpbase.system.roles` (`admin` by default), and a scheduled job named in a policy holds only that job's grants. There is no "system skips the check". The system principal is let into no vault: work in a user's vaults runs as a job on that user's behalf (`jobContextForOwner`), as the start-up vault upgrades do.
- __A page the system makes for a user__, the profile page at sign-up and the new profile page of a rename, is saved by the system job with `createdFor: <username>`: the user becomes its author and editor, and the job's own `page-create` decides. `createdFor` is refused from any context but the system principal's job, and refused for a page that already exists: the job never edits that page instead, whatever the caller's own existence check answered. A new account is given no `page-create` of its own.
- __After a rename__, each referring page's link fix is a write as the person renaming. A page they may not edit is left unchanged and named in the rename's answer when they may read it (`linksNotRewritten`; the view after a form rename lists it), and left out when they may not.
- __A page restored from the trash__ (`PageManager.restoreDeletedPage`) is created again where it was, so the door decides `page-create` there first; in a vault, only its owner.
- __A context an add-on minted__ ([#2259](https://github.com/jwilleke/ngdpbase/issues/2259)): `host.systemContext` and `host.jobContextFromSystem` give the system principal stamped `addon: <slug>` (`JobContext.addon`), which only the host sets. At the door it changes only a page authored `addon:<slug>` (what the accounting add-ons do to their shipped pages), creates no page, is never the system job (no `createdFor`, no shipped author) and is never admitted to a vault. `host.jobContextFromRequest` takes only an `ApiContext` made from a request core's middleware wrote, so an add-on cannot name a user ([#2738](https://github.com/jwilleke/ngdpbase/issues/2738), below). An add-on that is hostile code in the server process has `fs` anyway; this guards against a buggy add-on. `PageManager.getCurrentPageProvider(key)` hands its provider (whose `savePage` and `deletePage` skip the door) only to a caller passing core's `CORE_PAGE_PROVIDER_KEY` (`src/context/corePageProviderKey.ts`), which `host` does not carry, and returns `null` to anyone else ([#2739](https://github.com/jwilleke/ngdpbase/issues/2739)); `lint:addons` still fails an add-on that calls it, as an early warning.
- A refused create is recorded as `authorization-deny` (action `page-create`), as a refused edit or delete is.
- `PageManager.mayEditPage(id, ctx)` is the affordance for the same decision: it records nothing. A door never asks it.
- `deletePage` records `page-delete` before the delete (on-failure refuse). A caller that recorded the delete itself passes `{ audit: { skip: true } }`.

## Who may change a page is its system-category's policies

What a user may do to a page is decided by the page's `system-category` and the policies, nothing else ([#2255](https://github.com/jwilleke/ngdpbase/issues/2255)). There is no `access:` frontmatter any more: install no longer stamps it, nothing reads it, and a page that still carries a limit is named in the log and listed in Admin → needs attention ([#2269](https://github.com/jwilleke/ngdpbase/issues/2269)). `PageManager.reportLegacyAccessLimits` runs at start, from `WikiEngine.initializeAddons`, after required pages and add-on pages are seeded (the stamp exemption reads the seeded-pages record that seeding fills; a failing scan is logged and start-up goes on). It lists every page whose `access:` had a non-empty list, with how many and which, A–Z, the first 50 named, each with what it limited in plain words: a `view` or `read` list is reading, `edit` is changing, and `create`, `delete`, `rename`, `upload` and `export` are named as themselves; any other action is "use". `savePage` and `deletePage` keep the list current, and it clears when the last page is fixed. A private page (`private: true` or `'true'`, as the sitemap reads it) is counted and not named, with a line saying that its owner's sign-in moves the limit where that limits the same people and that, for any other, its owner sets its Audience or Author Lock; a page in a person's vault (`vaults/{owner}/{store}/{title}`) is private by where it is and is counted the same way, flag or not ([#2509](https://github.com/jwilleke/ngdpbase/issues/2509)); a page in a shared folder (`shared/{folder}/{title}`) is skipped, as `access:` was never read there. The old `{ edit: [admin] }` stamp is left out only where install wrote it: on a shipped page (its uuid is in the site's seeded-pages record) whose system-category, read the way the policies read it (trimmed, lowercased, the site's default when absent, `normalizeSystemCategory`), is not `general`. The same value on a general page, or on a page the site made, is someone's own rule and is listed (`limitsLeftByUpgrade` in `src/utils/legacyPageAccess.ts`). Before that scan, `PageManager.convertLegacyAccessAtBoot` converts the limits that have an exact replacement ([#2466](https://github.com/jwilleke/ngdpbase/issues/2466)), and only those; nothing is guessed. Administrators hold `admin-system` through policy, and an Author Lock always lets `admin-system` holders through, so a conversion is exact only when the policies in force give `admin-system` (or `*`) to the `admin` role and nobody else (`adminsAreRoleAdmin`, `src/utils/upgradeLeftovers.ts`). Then, and only then, `exactReplacement` accepts one shape: an `edit` list of exactly `admin` becomes an Author Lock (when the page has no author, or its author holds `admin-system`: `PageManager.authorHoldsAdmin` asks the permission check, `PolicyDecisionPoint.permits`, for that account with its roles resolved now from the role store, never from a stored field, because a user record has no `roles` field ([#2509](https://github.com/jwilleke/ngdpbase/issues/2509)); an author who is not a known account, or is the system's own, is not an administrator). A page in a person's vault is the exception: its owner comes from its path, so it converts only when its author is that owner. A page with no author, or with another person's (an administrator's included), is no match, because the Author Lock would let only that author and administrators edit it and lock the owner out of their own page; the owner need not hold `admin-system`, the vault being theirs. A role store that cannot answer is not a "no": `authorHoldsAdmin` first reads the account's roles strictly (`RoleManager.resolveUserRoles` with `strict`, which throws instead of answering no roles), so the page is tried again at the next sign-in and the person is not recorded as done. An Author Lock only refuses, so it cannot widen access. Nothing becomes an Audience: an Audience lets a person it names view the page outright, past the access rules, so converting a `view` list could let in someone the rules keep out. Every other shape stays: a `view` list, an `edit` list naming anyone else, another action, a list that is not plain names, a private page at start-up, in a vault or flagged (see below), and every page on a site where administrators are not provably the `admin` role.

__Private pages, at sign-in.__ The system may not write a private page, so start-up leaves each one. When a person signs in, `AuthManager.completeSignIn` starts `PageManager.convertLegacyAccessOnSignIn` for them on a later turn and does not wait for it: it cannot slow or stop the sign-in, and a failure is logged and nothing more. It runs as that person, with the subject their next request would carry, so every read and save is decided by their own permissions (the permission check on the page, never a system job), and it looks only at their own private pages: a page with `private: true` whose author they are, and every page in their own vault, `vaults/{their username}/…` ([#2509](https://github.com/jwilleke/ngdpbase/issues/2509)). Another person's vault, and a shared folder, are never looked at. The pages in people's vaults are not in the page provider's list, so the scan and the sign-in pass list them through the store listing instead ([#2514](https://github.com/jwilleke/ngdpbase/issues/2514)): the scan as the system, which reads open vaults only, and the sign-in pass the signed-in person's own vaults and nobody else's; a closed vault is not listed, so its pages are neither counted nor converted until it is open, and a person with a vault that could not be opened is not recorded as done: the pass runs again at their next sign-in and after an unlock. Never list vault pages through a call that logs a page's name or path on failure (`getPage` does); `listPrivateStorePageInfo` counts what it cannot read and logs nothing. The copy of an encrypted vault page is its stored (sealed) bytes, never plaintext outside the vault. The rules are the same as at start-up: the same exact matches, a copy in `upgrade-backups` first, the page's last-modified date and editor kept, and each file read, copied and saved under the page's write lock. A page their permissions refuse, or whose save fails, is left as it is and tried again at their next sign-in; so is a page that could not be judged because a lookup failed (the identity store, the user store, or the access rules not being loaded yet), which is not the same as "no exact match" and is never recorded as final. If the identity store cannot answer at all, the pass does nothing and the person is tried at their next sign-in; if it fails on one page's author lookup, that page is skipped as "could not tell" (never as "not theirs"), the others are still looked at, and the person is not recorded as done. A site with no access rules, or with them switched off (`ngdpbase.access.policies.enabled` not `true`), has nothing to judge a limit against, so a person with a limited private page is tried again at every sign-in; the cost is bounded (one page listing and one lookup per limited private page, never two passes at once for one person). The pass runs once per person: when every one of their pages was converted or has no exact match, the person is recorded in `upgrade-signin-done.json` in the instance data folder and is not scanned again. A record that exists but cannot be read is logged and left as it is, never written over, so other people's entries are not lost; each person is then checked again at the next start. A private page it converts is counted in Admin → needs attention and never named, in the banner or the log (a vault page is named by its uuid alone, never by its owner or its vault; a failure is logged as the error's class and the page's uuid, never its message, which can carry the title; a page marked `private: 'true'` as text is hidden the same way as `private: true`), and the count of private pages left there drops as owners sign in. A converted page loses its `access:` and gains `author-lock`; its last-modified date and editor are kept. The file is copied first to `upgrade-backups` in the instance data folder (owner-only, never overwritten, one copy per page per start; the copy of a page whose save fails is removed again while the file is still as it was, so a page that fails at every start adds none; if the file was already rewritten, the copy is the only original and is kept), the change is logged by page, and the file is read again, compared and saved while holding the page's write lock, so a save made meanwhile is never written over: a page that is not the one copied, whose file changed, or that has no uuid (the lock is keyed on it) is left alone. Page names and messages in the log and the banner are cut at 200 characters. The copies are never removed: they stay in `upgrade-backups` until someone deletes them, so a copy of a private page keeps the page as it was stored (its text included) outside the page store. The folder is owner-only (mode 0700) and each copy 0600; the person who runs the server can read the pages anyway, so nothing more is exposed, but delete the copies by hand once you no longer need to go back. A page that could not be converted is left alone, counted, and listed by the scan below. The conversion does not restore the old limit's bypass of the access rules: a converted page still needs the site's policies to allow the edit, as every page has since #2255. Running again finds nothing to convert. The conversion is listed in Admin → needs attention, as `PageManager.getAttentionItems()`, with the count and each page's name, in plain words. Pages it left stay in the scan's list. The conversion is a change: the old `access:` had stopped applying, so before it an editor could change such a page, and after it only the page's author and administrators can. The list itself moves nothing; it tells the administrator to set the page's Audience or Author Lock, or add an access rule. The list is read live, as `PageManager.getAttentionItems()`, which `Engine.getDegradedManagers` adds as its own needs-attention entry beside the manager's status: it does not use the manager's one status slot, so a vault outage or authorship report neither replaces it nor is replaced by it. A manager may expose `getAttentionItems()` for any such live item.

- `page-edit`, `page-delete` and `page-rename` are granted on `system-category` resources, never on `page` / `*`. The shipped policies make four groups, as ordinary policies: pushed pages (`system`, `documentation`, `addon`) are changed by holders of `pushed-pages-edit` / `-delete` / `-rename`, shipped only to admin; self-managed pages (`capture`, `user-profile`, and the journal add-on's `journal`) by their author, through a policy with the condition `resource:owner equals subject:id`, and by admin; `general` pages by the roles that held the three on every page before; a page in a shared folder (`shared`) by `shared-folder-file` on its folder plus the `shared` category's own grant. A category no policy covers is changed by nobody, admin included. The upgrade check `pages-nobody-can-edit` finds it on the first start under a new version (one `[UPGRADE]` log line, and an item in Admin → After updating when it has public pages; vault pages are not counted); it runs once per version, so a category that loses its last edit policy later is found at the next version, and a prerelease such as `5.43.0-beta.1` skips a check that shipped in `5.43.0`. The open-write-rules to-do (an allow rule giving `anyone` or `authenticated` more than `page-read` and the permissions an add-on marks `"read-only": true`, or page writes to a non-admin role; an add-on marking a permission that is not its own (a core permission, one the site defined in its own file, another add-on's), or `*`, is refused like any other add-on entry for a key it does not own, and the start-up log names each permission marked read-only) is not once per version: `openWriteRules` reads the policies in force each time Admin is shown. The older "Access policies need review" item leaves those allow rules out (`coveredByUpgradeNotice` on the finding), so each is shown once; denies stay in it. Each deny in it has a __Mark as checked__ button (`POST /admin/access-policies/deny-checked`, asking `config-manage` and the fresh sign-in a policy edit asks): `PolicyEvaluator.markDenyChecked` saves the rule's id and a fingerprint of its content in `ngdpbase.access.checked-denies`, through `ConfigurationManager.setProperty`, which records the change. The item is back when that rule's content changes, and a new deny always shows. The mark only hides the item; no decision reads it. The passkeys-need-https to-do (passkeys on while the site's address cannot support them) is live the same way: `AuthManager.passkeysCannotWork()` is asked each time, and the item carries a __Turn passkeys off__ button that posts to the ordinary configuration save.
- A site that narrowed a shipped role policy does not get the page write back from these category policies ([#2270](https://github.com/jwilleke/ngdpbase/issues/2270)). The narrowing is its own setting, `ngdpbase.access.narrowed-role-writes` (`NARROWED_WRITES_KEY`), a list of `{ role, action }` pairs. `ConfigurationManager.loadConfigurations` reads the stored copies of `editor-permissions`, `contributor-permissions` and `demo-admin-access` as the site saved them, from the file and before `migrateStoredPageWritePolicies` rewrites them (`narrowedRoleWrites`, `src/utils/pageWritePolicies.ts`), and compares each with what the shipped one held on `page:*` (the `MOVED` table); a write a copy lacks is added to the pairs, in memory, and the next write of the file stores them (there is one writer, `saveCustomConfiguration`, reached from every `setProperty`). `applyNarrowedRoleWrites` at load and `setProperty` on the policy list or on the pairs leave every pair out of every category policy in force with `withoutNarrowedWrites`, for that role only. It splits a policy several roles share into one for the others and `<id>-<role>` for the narrowed role (the id made unique against every id in the list, a suffix -2, -3), keeps the condition and resources, and drops a policy no subject has anything left of; `general-page-write`, `general-page-edit`, `self-managed-author-*` and the journal add-on's author policies are covered the same way. These split policies exist only in the policies in force; nothing is stored in the policy list for the narrowing, so every stored list passes `PolicyValidator.policyProblems`, a category policy a release or add-on adds later is narrowed, and deleting or editing one in Admin → Configuration cannot give the write back. The list in force is what `getProperty` returns, so Admin → Configuration and every writer that reads the list and saves it back (the Shared folders screen, the uneditable-pages button) post it narrowed. `setProperty` on the policy list therefore passes it through `restoreNarrowedWrites` first, against the merged list before the save. The narrowing shows a rule with a narrowed role as a base piece (the rule's id, the other subjects) and one `<id>-<role>` piece per narrowed role. A role piece posted exactly as shown is folded back onto the base piece only when the base piece is still the original apart from `subjects`, `name` and `description` (`sameApartFromWho`): the role's subject is put on it and the role piece is not stored (with the base also as shown, that is the original rule). A base edited in anything else (an action, a resource, a category, the effect) is not folded onto, because narrowing only touches a rule whose resources are all `system-category`, and a role piece folded onto a `page:*` resource, another category or a deny would get the removed write back at load; the role piece then stays a separate rule as posted, still narrowed. A base whose id was changed is a new rule with no base found, so the role piece is stored as posted too. A role piece the site edited or deleted is stored as posted or left out, and never replaced by the original; a base piece the site deleted is not brought back, so an unchanged role piece is stored as posted. A rule with no base piece (every subject was narrowed) is the original again when its pieces are as shown. A rule narrowing removed whole, which no screen showed, is put back unless the list has a rule with its id; everything else is the site's own and kept. The rule is never to take a write the site did not remove and never to give back one it removed or deleted. Not caught: a stale Configuration page, opened before the pairs were cleared, saves the pieces as the site's own once no pair is left to tell them from a rule of its own. No page says so; the reload advice is in `docs/access-policies.md`, not on the page. The stored list thus holds only the site's own changes, and taking a pair out of the setting gives the write back on every page, after any save. The cost: a stored category policy is also narrowed, so a site that wants a role to have a write again takes the pair out of the setting. A site's own policy that grants the role that write on `system-category` resources is narrowed too; it is logged by name at every start and shown in Admin → After updating (`ConfigurationManager.narrowingNotes.ownRules`, an own rule being one in the custom list that is not what the declared layers hold), and an Admin save does not delete it from the file. `readNarrowedWrites` reads the pairs and returns a plain-words reason for each entry it cannot read; `setProperty` never fails on one, the config save route refuses the value with `PolicyValidator.narrowedWritesProblems`, the load logs each entry and `narrowingNotes.unreadable` shows it in Admin, and what is skipped narrows nothing. Nothing reads the narrowing from the file once the pairs are recorded: a list holding `general-page-write` or `general-page-edit` already carries it. When a rule appears twice the last copy is read, as `mergeArrays` keeps it, and the functions are total (a hand-edited pair or policy that is not the expected shape is left as it is or not read), so `setProperty` cannot fail on one after memory changed. A list is read only when at least one shipped role copy in it still holds a page write on `page:*`: the migration strips every such write and every write of the file stores the stripped list, so a list without any says nothing about what the site did. Such a list, saved by 5.43.0 to 5.45.0, is not read as narrowed, and a site that narrowed and then saved on those releases is not detected. A copy that is a deny, names `*`, covers something other than `page:*`, or is absent is not read as narrowed, and a stored policy that is not a shipped role copy keeps what it says. `admin-full-access` is in the `MOVED` table but is not narrowed here (admin holds the writes through the category policies, and the stored copy is only rewritten), and `vault-owner-permissions` is not handled: nothing is read from it. It is reported once per policy in the start-up log and as the Admin → After updating to-do `narrowed-role-writes`, read live from `ConfigurationManager.narrowedRoleWrites` each time Admin is shown, not from a manager's single status slot; the field is cleared when the file is written.
- A page write is asked as one permission (`page-edit`) and granted under either name: a policy granting `page-edit` or `pushed-pages-edit` on the page's category answers it (`pageWriteAlternatives` in `src/utils/permissionCatalog.ts`). Which categories are pushed is the policies' to say.
- The PEP sends the page's name; the PDP asks the PIP for what the policies read about it (`PolicyInformationPoint.pageAttributes`): its `system-category` (lowercased; the default one when it has none; `shared` in a shared folder) and its `owner`, from `author`. No route passes a page's attributes. A page that cannot be read has none, so no category grant applies.
- Asked with no page (`hasPermission('page-edit')`, a token's scope, a proxy grant, an affordance), a page write holds when some enabled category grants it; `shared` (bound to shared folders) and disabled categories do not count, so a reader holds none of the three ([#2268](https://github.com/jwilleke/ngdpbase/issues/2268)). A door that writes a page asks about the page (`hasPermissionOn`, the page door, `savePage`).
- `hasPermission('page-edit')`, `hasPermission('page-delete')` and `hasPermission('page-rename')` mean "on some category". They are for an affordance or a token's scope and must never be a door: they say nothing about the page or other resource the route then writes.
- A proxy's actor must hold the action themselves. Asked about a page outside a vault or shared folder, the actor is asked about that page's category. Inside a vault or a shared folder the actor is asked the bare capability, never with the `vault` or `shared-folder` attribute: those matchers assume the container rule admitted the subject, and for the actor it did not ([#2267](https://github.com/jwilleke/ngdpbase/issues/2267)).
- A save that changes a page's title is a rename too: `savePage` asks `page-rename` on the page as well as `page-edit`.
- `author-lock` and `audience` still only narrow a decision. A shipped page has no route-level exception: its category decides.

## Only a holder of page-categorize sets a page's system-category

Nobody but a holder of `page-categorize` (shipped to admin) sets or changes a page's `system-category` (operator, 2026-10-29, [#1503](https://github.com/jwilleke/ngdpbase/issues/1503); the permission since [#2255](https://github.com/jwilleke/ngdpbase/issues/2255)). The rule is one method, `PageManager.systemCategoryForWrite(ctx, requested, current, fallback)`, which asks the PDP for `page-categorize` with the requester's context, never a role name.

- For anyone else, a new page is the default system-category (`general`; a takeout import, the system-category whose vault it goes into) and an existing page keeps its own. A request naming any other is refused with a 403, "Only administrators can set a page's system category", never silently rewritten.
- `shared` is set by nobody: `savePage` gives it to a page created in a shared folder, and refuses any other save that names it, a holder of `page-categorize` included. Moving a page into or out of a shared folder is [#2263](https://github.com/jwilleke/ngdpbase/issues/2263).
- Every write path that takes a system-category from a request asks it: the create form, the editor and raw editor (`/save`, which also covers rename and the Private-box move), the ingest API and the takeout import, `core.private-store` on `/import` (`systemCategoryForWrite` in `src/managers/ImportManager.ts`, [#2118](https://github.com/jwilleke/ngdpbase/issues/2118)). A path that sets the category itself (capture, the profile page, an add-on's own pages) is the feature's choice, not the requester's, and does not ask.
- The editor's picker is shown to administrators only; that is an affordance, the server is the door.

## Every security-relevant call carries a context

A manager method that decides access, writes an audit record, or acts on someone's behalf takes the context it was given, positionally. Forward it; never rebuild `{ username, roles, isAuthenticated }` from parts, because the rebuild drops `viaToken` and with it the agent-token scope ceiling. `scripts/check-permission-subject.ts` fails the commit on a rebuild in route code. A job or timer uses `JobContext`; boot paths that act use the system principal. An omitted actor is not "the system"; it is nobody, and the record is wrong.

Hand the deciders the context as you were given it. `pdp.decide`, `pdp.permits` and `pdp.holds`, and `PolicyInformationPoint`'s page questions (`canUserAccessPage`, `pageAffordanceFor`, `filterAccessiblePages`, `audienceAdmits`, `canUserAccessMediaItem`, `canAccessPrivateContainer`), take an `ActorContext` (a request's subject or a job's `JobContext`) and turn it into the subject they decide on themselves, so a job's roles are resolved at decision time and its `viaToken`, `viaShare` and `viaProxy` keep their ceilings ([#2022](https://github.com/jwilleke/ngdpbase/issues/2022)). There is one conversion, `decisionSubject` in `src/context/ActorContext.ts`, called only by those two. Never convert a context before asking: `npm run lint:context` fails the commit on a call to `toPermissionSubject` or `decisionSubject` anywhere else. This binds add-ons too.

## A request's subject and a job's context are ones core made

An add-on holds the real `req`, and could build a lookalike. `host.ApiContext.from({ userContext: { username: 'alice', isAuthenticated: true } })` and a literal `{ username: 'alice', origin: 'request', requestedAt }` have the shape of alice's request and of a job she queued, so [#2738](https://github.com/jwilleke/ngdpbase/issues/2738) tells them apart by where they came from. Core records what it makes in a `WeakSet` (`src/context/coreMint.ts`); the mark is not a property, so a spread copy (`{ ...ctx }`) loses it.

- The session, bearer and share-link middleware (`src/app.ts`, `src/middleware/bearerAuth.ts`, `WikiRoutes.shareResolve`) mark `req.userContext` with `markRequestSubject`, which also freezes it. Without the freeze a route could set `req.userContext.username = 'alice'` on an object that still carries the mark. Nothing in `src/` writes to it after the middleware; if you need a changed subject, make a new one and mark it.
- `host.ApiContext.from` refuses a `req` whose `userContext` is not marked, and `host.jobContextFromRequest` refuses an `ApiContext` whose subject is not. Core's own `ApiContext.from` is unchanged.
- `isJobContext` is true only for a context core made (the `jobContextFrom…` constructors, `systemContext`, `scheduleContext`). A literal, or a copy made by spreading, is read as an ordinary subject, which has no `origin`, so it carries no job's standing. `BackgroundJobManager.enqueue` refuses one.
- Code that copies a job context on purpose marks the copy again with `markJobContext`, and only when what it copied from was marked: `withoutKeyHandle`, the add-on stamp (`asAddon`, `asAddonRun`), the run context the job manager hands a job, and a context read back from the job state on disk (`rehydrated`). A new copy site that skips this makes a context core treats as unmarked, so a test for it fails closed, not open.

__What this closes, and what stays.__ A plain `{ username: 'alice', isAuthenticated: true }` handed straight to a core manager, such as `PageManager.savePage`, is refused: `decisionSubject` (`src/context/ActorContext.ts`) throws `UnmarkedSubjectError` and logs `decision.subject.refused` for any subject core did not mark ([#3116](https://github.com/jwilleke/ngdpbase/issues/3116)). Core marks the subjects it builds (`markSubject`), and whoever copies one on purpose (`{ ...subject }` is a new, unmarked object) marks the copy again. Tests build their subjects with `actor()` from `src/test-support/actors.ts` or `markSubject`. What stays open: the mark keeps a hand-written literal out of the managers, not out of code that runs in the server process. The PIP's subject factories (`subjectFor`, `systemSubject`, `anonymousSubject`, `resolveSubjectNow`) hand any caller that can reach the engine a marked, mutable subject, and a module that imports `coreMint.ts` can mark its own object. An add-on that is hostile code in the server process can do far more, and this guards against a buggy one. Closing the factories is tracked in [#3462](https://github.com/jwilleke/ngdpbase/issues/3462).

## A shared folder opens by permission

A shared folder's pages and files ([#2125](https://github.com/jwilleke/ngdpbase/issues/2125); [SharedFolderManager](../managers/SharedFolderManager.md#folders)) are read with `shared-folder-read` and added to, changed and deleted with `shared-folder-file`, asked of the PDP with the caller's context and the folder as the policy resource (`shared-folder`, `shared/<name>`), through `permitsInSharedFolder` in `src/utils/sharedFolderAccess.ts`. Never a role, never the vault owner rule, never the vault policy, and never a share link. A folder lists no roles; a policy names the folder. The shipped folder policies (`shared-folder-default`, `shared-folder-admin`, `shared-folder-executive-read`, `shared-folder-executive-file`; operator, 2026-10-30, [#2095](https://github.com/jwilleke/ngdpbase/issues/2095)) are the examples under [Roles, permissions and policies](#roles-permissions-and-policies); a site delegates `shared-folder-file` on a folder to anyone else (a secretary on `shared/executive`) by its own policy, never by a new permission. Reading opens the folder's key, so a key in hand is never permission to write: the page door asks `shared-folder-file` itself (`PageManager.assertMayFileInSharedFolder`, in `savePage` and `deletePage`), and the file door asks per action (`AttachmentManager.mayInVault`). Code that reaches a folder goes through the page and file doors, which already ask; a new door asks `SharedFolderManager.mayInFolder` (or `permitsInSharedFolder`) for the action it does. A folder's key reaches the store I/O only for a context the PDP has permitted on that folder, so never copy a subject (`{ ...ctx }`) before reading a folder: the copy holds no key.

Since [#3035](https://github.com/jwilleke/ngdpbase/issues/3035) the shipped `shared-folder-admin` policy applies only when `subject:aal` is 2 or more, so an administrator reaches every folder only from an AAL2 sign-in; `/shared/default` asks no level. See [Authentication developer guide](authentication-developer-guide.md#a-credential-with-no-sign-in-level-and-what-a-token-may-reach-3035).

## A vault is its owner's; an administrator may enter one that is not encrypted

Private stores are decided by their container: `mayActInPrivateContainer` admits the owner, a share link the owner issued for that vault, or a proxy whose grant carries `vault-proxy`, and no role. One exception, at a door only ([#2255](https://github.com/jwilleke/ngdpbase/issues/2255)): when `ngdpbase.vaults.admin-access` is true (shipped true, read on every request, listed `sensitive`), a holder of `admin-system` may read, change and delete pages inside another person's vault that is not encrypted (`PolicyDecisionPoint.adminMayEnterVault`, asked by `mayEnterVaultAtDoor` from `permitsInVault`, `holdsInVault`, `PageManager.checkPrivatePageAccess` and the `/vaults/…` route gate `WikiRoutes.privatePageRoute`, which asks it without recording because the page door behind it records, [#2413](https://github.com/jwilleke/ngdpbase/issues/2413)).

- An encrypted vault always needs its key, whatever the key says; it is not entered. A share link, a proxy or an agent token never uses the exception.
- A person who made a share link can always revoke it at their own session, with no permission check ([#2522](https://github.com/jwilleke/ngdpbase/issues/2522), slice 3 of [#2247](https://github.com/jwilleke/ngdpbase/issues/2247)). `sharesRevoke` and `myVaultLinksRevoke` read the record and compare its maker before asking for any permission; when the request carries a ceiling (`carriesCeiling`: an agent token, a proxy or a share), the old `share-revoke` or `profile-manage` check still applies, so a token never gains what its owner's session has. A manager revoking someone else's link, on either route, passes `{ asManager: true }`; `revoke` never infers it from who the actor is ([#2523](https://github.com/jwilleke/ngdpbase/issues/2523), slice 4). The manager check is `share-manage-all` alone: not `share-revoke`, not `profile-manage`, not `admin-system`, and not the vault admin-access setting, because the revoke reads no page. `GET /my/shares?view=all` is checked the same way, writes no audit entry, and builds no address and reads no page, so it shows a name and a count and never a page title.
- A raw-frontmatter save (the admin raw editor) is written as typed, so the provider places a `private: true` page by the typed `author`. The door decides the vault from that same author, so the check and the write are about one vault ([#2258](https://github.com/jwilleke/ngdpbase/issues/2258)).
- Every such access at a door is recorded as `vault-admin-access`, with the administrator as the actor and the owner, vault and page named. An affordance records nothing.
- Lists and search keep the owner's rule alone: an administrator is not shown other people's vault pages.

## Roles, permissions and policies

How access fits together. The full rules of evaluation are in [access-policies.md](../access-policies.md); this is the model a developer works from, with the shipped policies as examples.

- A __permission__ is a named action, such as `page-edit` or `shared-folder-file`, declared in `ngdpbase.permissions.definitions`. Code only ever asks for a permission (`hasPermission`, `canAccess`, `pdp.decide`), never a role.
- A __role__ is a name in `ngdpbase.roles.definitions` that accounts hold. It grants nothing by itself; its description says what the policies naming it add up to.
- A __policy__ in `ngdpbase.access.policies` connects them:
  - `subjects`: who, a `role` (or a scheduled `job`, or `authenticated` / `anyone`, which take no value);
  - `resources`: what, a resource type and a pattern, such as `page` / `*` or `shared-folder` / `shared/executive`;
  - `actions`: which permissions;
  - `effect`: `allow` or `deny`;
  - `condition` (optional, [#2255](https://github.com/jwilleke/ngdpbase/issues/2255), [#2261](https://github.com/jwilleke/ngdpbase/issues/2261)): XACML 3.0 in lowercase ([#2330](https://github.com/jwilleke/ngdpbase/issues/2330)): one function named for its XACML function, whose value is the array of its arguments, `{ "string-equal": [ { "attributeid": "resource:owner", "datatype": "string" }, { "attributeid": "subject:id", "datatype": "string" } ] }`. An argument is an attribute, `{ "attributeid": …, "datatype": … }`, whose `attributeid` starts `subject:`, `resource:` or `environment:`, or a literal, `{ "value": …, "datatype": … }`; `datatype` is required on both, and a datatype that does not match the attribute's declared type or the function's type is a validator problem (the evaluator still fails closed on it). Functions: `string-equal`, `integer-equal`, `boolean-equal`, `string-is-in`, `integer-is-in`, `integer-greater-than`, `integer-greater-than-or-equal`, `integer-less-than`, `integer-less-than-or-equal`, and `and`, `or`, `not` over other conditions (`not` takes an array of one), nested at most 4 deep. There is no not-equal: it is `not` around an equal. The old shape (`{ "attribute": …, "equals": … }`, `any-of`, `all-of`) is refused with a message that shows the new form, with no fallback. The function table and the depth limit live in `src/utils/policyAttributes.ts`; the evaluator (`conditionHolds`) and the validator (`conditionProblems`) both read it, so add a function there and nowhere else. The attributes are those declared in `ngdpbase.access.subject-attributes` (`subject:id` always; `subject:aal`, and a site's own such as `department-id` from `profile:department`) and those declared on the `page` resource type in `ngdpbase.access.resource-types` (`system-category`, `owner`). `PolicyInformationPoint.subjectAttribute` is the only reader of a subject attribute: a request cannot send `aal` or `department` and have it believed. `subject:aal` is read from the session's sign-in record (a token's or job's from the level stored when it was made, which is the granting session's and never higher); `account:`/`profile:` refuse the password, email, roles and the other `SENSITIVE_USER_FIELDS`. Someone not signed in, a share visitor, a token made before the level was stored and a job with none have no `subject:aal`: the condition is unknown and fails closed, and a signed-out request is sent to sign-in by the route as for any action that needs an account. `subject:aal` is not `"step-up": true`: step-up asks for a fresh factor now, `subject:aal` asks what level the session reached. `environment:<name>` is declared in `ngdpbase.access.environment-attributes` (a boolean, from `schedule:<name>` or `config:<key>`) and read only by `PolicyInformationPoint.environmentAttribute`; the PDP and the list path each take one `environmentReader()` per decision or listing, so the clock is read once. A `config:` source may read any key, secrets included, so never log, audit or put in a message the value an environment attribute read (the validator's messages name the key); a missing schedule or a non-boolean value is missing and fails closed. To add an environment source, add it to `ENVIRONMENT_SOURCES` in `src/utils/policyAttributes.ts` and `environmentAttribute`, with a test. To add a subject source, add it to `SUBJECT_SOURCES` in `src/utils/policyAttributes.ts` and `PolicyInformationPoint.readSubjectSource`, with a test; to add an attribute that uses an existing source, edit configuration only. When you forward or rebuild a subject, carry `signIn`, `aalCap`, `viaToken` (with its `aal`) and `grantedAal`; `aalFactsOf` copies them by name. Each node is true, false or unknown: a comparison reading a missing attribute is unknown, a true branch decides `or`, a false branch decides `and`, and `not` of unknown is unknown. An allow applies only when the condition is true; a deny applies when it is true or unknown, so a missing attribute fails closed. Write a new deny with that in mind: `{ "not": … }` over a missing attribute denies. The same holds for a value of the wrong type (`"5"` for an `integer`, an array for a scalar): it is read as missing, never coerced. A condition is bounded (`is-in` and `and`/`or` at 256, 512 nodes in all, 4 deep) and each policy's is checked and compiled once and kept, for listings and single decisions alike, until the configuration changes: `ConfigurationManager.getRevision()` changes on every load, reload, save, reset, restore and add-on runtime value, and the evaluator compiles again on the next decision ([#2279](https://github.com/jwilleke/ngdpbase/issues/2279)). Never change a value `getProperty` returned in place; the revision cannot see that. `PolicyValidator.policyProblems` runs in three places only: in Admin → Configuration on save (a policy with a problem is refused and the problems are shown) and when the page opens (the problems in the policies in force are shown on that key's row), and in Admin → After updating before the `pages-nobody-can-edit` button saves its policy (`src/upgradeChecks/uneditablePages.ts`). At start-up the validator does not run: `PolicyEvaluator` checks each condition itself (`conditionProblemsInForce`, with the same `conditionProblems`) and the boot log and the needs-attention entry report it. The evaluator still fails closed on it at every decision (an allow never applies, a deny always does).
  - __A deny overrides any allow__ among the policies that match: the rule-combining algorithm is `deny-overrides`, named in `ngdpbase.access.rule-combining-algorithm` (the only value accepted: another is refused on save and stops the site at start-up; the start-up log states it, `Access policies: 25 loaded, rule-combining-algorithm deny-overrides`, and Admin → Configuration shows it above the policies). A policy has no `priority`: order and priority don't matter, and a leftover one is ignored and reported once at start-up ([#2330](https://github.com/jwilleke/ngdpbase/issues/2330)). With no deny, any matching allow permits; no match is a refusal. Every decision returns the ids of the policies that decided it (`Decision.policyIds`), and a recorded refusal carries them: a refused page edit, create, delete or rename is an `authorization-deny` record with `metadata.policyIds` ([#2272](https://github.com/jwilleke/ngdpbase/issues/2272)), and `metadata.conditionNotMet` names allows that matched but whose condition was not met ([#2288](https://github.com/jwilleke/ngdpbase/issues/2288)). A page-write form POST refused to someone not signed in is answered by `WikiRoutes.refuse`: a redirect to sign-in for a form, a 401 for JSON, never a bare 403 ([#2289](https://github.com/jwilleke/ngdpbase/issues/2289)).

### Aiming a permission at a resource

A policy's resource pattern aims its permissions at the resources it matches (micromatch globs). A check names the resource it is about, and only policies whose pattern matches it count: `shared/*` matches every shared folder, `shared/executive` that folder alone, `page` / `*` every public page (not a vault page, whose name holds a `/`). So one permission, `shared-folder-file`, is "file in the Executive shared folder" in one policy and "file in every shared folder" in another; no per-folder permission is needed.

### Capability check and resource check

- A __capability check__ asks a permission with no resource (`pdp.permits(ctx, 'admin-system')`, `hasPermission('page-delete')`): "may this subject do this kind of thing at all?".
- A __resource check__ asks it about one resource (`canAccess('edit', page)`, `permitsInSharedFolder(pdp, ctx, 'page-read', 'executive')`), with the resource's attributes, such as `shared-folder: shared/executive` or the page's `vault`.

A resource attribute is supplied only when that resource is asked about, so a grant aimed at a `shared-folder` or a `vault` never answers a capability check or a check on anything else: `pdp.permits(ctx, 'shared-folder-read')` is false for every account, administrators included. The page writes are the one exception: asked with no page, they hold when some enabled category not bound to a shared folder grants them ([above](#who-may-change-a-page-is-its-system-categorys-policies)).

### Examples

Every account (the role `ngdpbase.user.account-roles` gives every account, never anonymous) may read and file in `/shared/default`:

```json
{
  "id": "shared-folder-default",
  "effect": "allow",
  "subjects": [{ "type": "role", "value": "vault-owner" }],
  "resources": [{ "type": "shared-folder", "pattern": "shared/default" }],
  "actions": ["shared-folder-read", "shared-folder-file"]
}
```

Administrators read and file in every shared folder:

```json
{
  "id": "shared-folder-admin",
  "effect": "allow",
  "subjects": [{ "type": "role", "value": "admin" }],
  "resources": [{ "type": "shared-folder", "pattern": "shared/*" }],
  "actions": ["shared-folder-read", "shared-folder-file"]
}
```

Executives read every shared folder, and file only in `/shared/executive` (two policies, one aim each). Their own vaults stay their owners': a vault is not a shared folder, and the vault container rule admits only the owner.

```json
{
  "id": "shared-folder-executive-read",
  "effect": "allow",
  "subjects": [{ "type": "role", "value": "executive" }],
  "resources": [{ "type": "shared-folder", "pattern": "shared/*" }],
  "actions": ["shared-folder-read"]
}
```

```json
{
  "id": "shared-folder-executive-file",
  "effect": "allow",
  "subjects": [{ "type": "role", "value": "executive" }],
  "resources": [{ "type": "shared-folder", "pattern": "shared/executive" }],
  "actions": ["shared-folder-file"]
}
```

A site delegates filing in `/shared/executive` to its secretary, with a role and a policy of its own (not shipped):

```json
{
  "id": "site-secretary-files-executive",
  "effect": "allow",
  "subjects": [{ "type": "role", "value": "secretary" }],
  "resources": [{ "type": "shared-folder", "pattern": "shared/executive" }],
  "actions": ["shared-folder-read", "shared-folder-file"]
}
```

Administrators hold the page and site permissions on every public page (abridged; the shipped list is longer):

```json
{
  "id": "admin-full-access",
  "effect": "allow",
  "subjects": [{ "type": "role", "value": "admin" }],
  "resources": [{ "type": "page", "pattern": "*" }],
  "actions": ["page-read", "page-edit", "page-create", "page-delete", "admin-system"]
}
```

### A site's own role and policy

A site adds both in its `app-custom-config.json` (on the instance's data volume, never in a manifest), the top layer of the configuration merge ([configuration-developer-guide.md](configuration-developer-guide.md)): the role as an entry of the `ngdpbase.roles.definitions` map, the policy as an entry of `ngdpbase.access.policies`, which merges with the shipped list by `id`, so the shipped policies stay. An add-on does the same in its own `config/default-config.json` ([add-ons guide](addons-developer-guide.md#permissions)). Adding a role or a policy grants no new permission name: grant an existing one, aimed at the resource.

```json
{
  "ngdpbase.roles.definitions": {
    "secretary": { "name": "secretary", "displayname": "Secretary", "description": "Files the board's papers in the Executive shared folder", "issystem": false }
  },
  "ngdpbase.access.policies": [
    {
      "id": "site-secretary-files-executive",
      "effect": "allow",
      "subjects": [{ "type": "role", "value": "secretary" }],
      "resources": [{ "type": "shared-folder", "pattern": "shared/executive" }],
      "actions": ["shared-folder-read", "shared-folder-file"]
    }
  ]
}
```

### Who can do X here

- On the site: Admin → Roles (`/admin/roles`) lists each role's permissions as the policies grant them, marking a grant that applies only somewhere (a vault, a folder); the policies themselves, with their resources, are `ngdpbase.access.policies`, listed on Admin → Policies (`/admin/policies`, [#1640](https://github.com/jwilleke/ngdpbase/issues/1640)): source, effect, subjects, resources, permissions, and `?permission=<name>` for the policies that name one permission. A holder of `config-manage` (after step-up) adds, edits, disables, enables, removes and resets policies there, written to the custom layer through `ConfigurationManager.setProperty` and checked by `PolicyValidator` first; a built-in policy is disabled (`"enabled": false` on a copy), never deleted, and "Reset to built-in" drops the copy. Admin → Permissions (`/admin/permissions`, [#1639](https://github.com/jwilleke/ngdpbase/issues/1639)) lists every permission entry with its source, its audit switch, on-failure rule and step-up flag, and the roles and policies that grant or deny it; a holder of `config-manage` (after step-up) changes the audit and step-up settings there, written to the custom layer through `ConfigurationManager.setProperty`. Admin → Shared folders (`/admin/shared-folders`) shows, per folder, the roles its own policies give and every other policy that reaches it ([#2126](https://github.com/jwilleke/ngdpbase/issues/2126)). Find the policies that name the permission, read their resource patterns, then their subjects; a matching deny wins over any allow ([#2255](https://github.com/jwilleke/ngdpbase/issues/2255)).
- In code: `PolicyDecisionPoint.usersHolding(action)` lists the accounts holding a permission, and `SharedFolderManager.foldersReadableBy(ctx)` the folders one subject may open. Never compare role names.

## A condition reads only what the server supplies

A policy's `condition` ([#2261](https://github.com/jwilleke/ngdpbase/issues/2261)) compares declared attributes of the subject, the resource and the environment. The request supplies only who is asking (the session or token), the resource it names and the action. Every attribute a condition reads comes from the server side, through the PIP, so a request cannot send `department` or `aal` and have it believed.

```mermaid
flowchart LR
  subgraph untrusted["Request (untrusted)"]
    req["Browser, API client, agent token<br/>session cookie or bearer token"]
  end

  subgraph server["Server (trusted)"]
    subgraph pep["PEP: where a decision is enforced"]
      routes["Routes<br/>ApiContext.requirePermission"]
      pmw["PageManager write check<br/>savePage, deletePage"]
    end
    pdp["PDP<br/>PolicyDecisionPoint + PolicyEvaluator<br/>deny overrides allow, missing attribute fails closed"]
    pip["PIP<br/>reads only declared attributes"]
    subgraph sources["Attribute sources"]
      fm["Page frontmatter<br/>author, department, system-category"]
      acct["Account and profile<br/>@id, department"]
      signin["Sign-in record<br/>aal"]
      vault["Vault<br/>owner, encrypted"]
      cfg["Config<br/>ngdpbase.vaults.admin-access"]
      sched["Schedule config<br/>ngdpbase.schedules business-hours"]
    end
    policycfg["Policy config<br/>ngdpbase.access.policies<br/>resource-types, subject-attributes,<br/>environment-attributes"]
    audit["Audit log<br/>decision + deciding policy ids"]
  end

  admin(["Admin edits config<br/>app-custom-config.json or Admin screens"])

  req -->|"identity + resource + action"| routes
  req --> pmw
  routes -->|"subject, resource, action"| pdp
  pmw --> pdp
  pdp -->|"attributes it lacks"| pip
  pip --> fm
  pip --> acct
  pip --> signin
  pip --> vault
  pip --> cfg
  pip --> sched
  policycfg -->|"validated at save and load"| pdp
  policycfg -->|"declared sources"| pip
  admin --> policycfg
  pdp -->|"permit or deny + policy ids"| routes
  pdp --> pmw
  routes --> audit
  pmw --> audit
```

What that means when you write code:

- __A source is code, an attribute is config.__ The sources (`frontmatter:`, `account:`, `profile:`, `sign-in`, `vault:`, `config:`, `schedule:`) are readers in `PolicyInformationPoint`. Config says which attributes exist and where each comes from, never how a source is read ([configuration guide](configuration-developer-guide.md#attributes-for-access-policies)). A new source is a new reader in the PIP, with a test that a request cannot supply its value, and an entry in the [attribute tables](../access-policies.md#subject-attributes).
- __A missing attribute fails closed.__ An allow whose condition reads one does not apply; a deny does. Never fill in a default for "do not know" (a vault whose state cannot be read is not `encrypted: false`).
- __Read facts once per list.__ A page list or search reads the subject's attributes and the environment once, and a vault's state once per vault; only a page's own attributes are read per candidate. A condition that costs a lookup per page is a performance regression: `SearchManager.conditionBudget.test.ts` holds a 5,000-candidate search to twice the time of one without conditions.
- __Every decision names its policies.__ `Decision.policyIds` is the deny that won, or the allows that matched when nothing denied; the refusal's audit record carries them. A test of a policy asserts the ids, as `projectDocuments.decisionTable.test.ts` does for the [worked example](../access-policies.md#worked-example-project-documents).
- __A `config:` source reads any key.__ A policy author can probe a secret's value through whether a condition holds, so a change to `PolicyInformationPoint.environmentAttribute` needs a security review. The value is never logged, audited or put in a validator message; only booleans can be read.
- __Why our own evaluator.__ The [#2255 comparison](https://github.com/jwilleke/ngdpbase/issues/2255#issuecomment-6653866027) kept our JSON evaluator over OPA and Cedar: Cedar in WASM took 124 µs a decision against 0.04 µs in plain JS, about 0.6 s for one 5,000-candidate search. It took two ideas from Cedar, which are built: a decision returns its deciding policy ids, and a deny overrides an allow.

## A signed-out write is refused before any route runs

Every request other than GET, HEAD and OPTIONS from a caller who is not signed in is refused by `signedOutWriteGate`, so a method nobody planned for (PROPFIND, SEARCH…) fails closed ([#2298](https://github.com/jwilleke/ngdpbase/issues/2298)), registered in `src/app.ts` after the session and Bearer middleware and before CSRF and every route. A form from a browser is sent to sign-in through `safeRedirect` (back to the page it was on, when the Referer is this site's); anything else gets the 401 JSON. The answer is the same whatever the route and whether its target exists, so it says nothing about the target. It is recorded as `authorization-deny` (`PolicyInformationPoint.recordRouteRefusal`) with `METHOD /path`, never the query or the body.

- __Signed in__ is the request's own subject: a session that signed in, or a valid Bearer or agent token. The gate asks no role and decides no access; a route it lets through still asks its own permission.
- __The list.__ Only the routes in `src/security/signedOutWrites.ts` are excepted, each with a reason: the steps of signing in (password, second factor, magic link, passkey, outside provider), sign-out, registration, password reset with recovery words, accepting an invitation, the emailed confirmations of a sign-in and of an email change, the contact form, and first-run install. A route a person reaches only once signed in (consent, the account-setup password, reauthentication) is not on it.
- __A new write route__ is closed to signed-out callers until it is listed. Add it with a reason only if a person must reach it before they can sign in. An add-on declares its own in `register()` with `host.allowSignedOutWrite({ method, path, reason })`; the path must be under `/api/<slug>/` or `/addons/<slug>/`, and a slug that is one of core's own prefixes there (`admin`, `page`, `tokens`…, `RESERVED_ADDON_SLUGS` in `src/security/signedOutWrites.ts`) is refused. Core's list and `allowSignedOutWrite` are the only ways onto it; it is sealed once the add-ons have loaded, and `resetSignedOutWrites` throws outside tests (see the [add-ons guide](addons-developer-guide.md#let-a-signed-out-caller-reach-a-route)).
- __Registered before the gate:__ only the OpenID Connect provider's protocol endpoints (`/oidc/*`, client authentication and PKCE) and the outside-provider `form_post` relay. `npm run lint:signed-out-writes` names any other route registered ahead of the gate, or in a file it does not cover. It reads the source line by line, so it sees `app.post(…)` (also `app?.`, a method on the next line, `app.route(…)`, `app.use('/path'…)`, `app.use(…Router)`) and `router.post(…)`/`apiRouter.post(…)`/`engine.app?.post(…)` in other files. It does not see a route hidden in inline middleware (`app.use((req, res, next) => …)`) or behind a helper such as `mountZz(app)`; anything registered after the gate is refused at run time whatever the lint sees. `npm run inventory:routes` has the same limits: it lists add-on routes mounted as `engine.app?.use('<prefix>', <routes>(…))` and add-on declarations written inline in that order, and not add-ons installed outside the repository.
- `npm run inventory:routes` prints every registered route with its handler, and for write routes whether the gate refuses it or the list allows it.
- `scripts/known-write-routes.json` lists every write route the application registers. `npm run lint:signed-out-writes` fails, naming the route with its file and line, when a write route is registered that is neither on the signed-out list nor in that file, in `WikiRoutes.registerRoutes` and in an add-on alike (#2315). After adding or removing a write route, run `npm run inventory:routes -- --known` and commit the result: a new line is a route that signed-out callers cannot reach.
- __A lost session on a listed route.__ A route on the list can still be reached with no session token, such as a cleared cookie or a session pruned from the store. CSRF then refuses it, and a page form from a browser with no signed-in subject is sent to sign-in through the same `safeRedirect` path, back to the page it was on; JSON and other callers keep the plain 403, and so does a signed-in caller with a bad token or a session cookie the browser never received (signing in could not work there).
- __Order inside a route.__ A write route that reads a request body asks who is signed in before it reads it: `/files/upload` checks sign-in before multer buffers the file, so a signed-out caller's upload is never read. A convert request from a signed-in caller without edit rights gets the same 403 for an absent page and an existing one.

## A closed account holds nothing

An account deleted or turned off loses every way in at once, through `AuthManager.closeAccess` ([#1765](https://github.com/jwilleke/ngdpbase/issues/1765)): its sessions in the live session store, and, on delete, its tokens, app grants, shares, proxy grants, credentials and consent records ([#1603](https://github.com/jwilleke/ngdpbase/issues/1603)). A session is also held to its account on every request, so one the close missed, or one whose username a new account took, is refused ([#1937](https://github.com/jwilleke/ngdpbase/issues/1937)). The rules are in [authentication-developer-guide.md](authentication-developer-guide.md#standing-rules). A new kind of access an account can hold is closed there, and anything that names an account only by its username must not outlive it: a new account can take the name.

## A person deletes their own account ([#2007](https://github.com/jwilleke/ngdpbase/issues/2007))

`UserManager.deleteOwnAccount(ctx, typedUsername)` behind `POST /profile/delete-account` is the one door. Every refusal comes before any role is removed or any record is written, in this order: not signed in, a token, share or proxy credential (always refused, even with step-up off), a typed name that is not the username, a system account, a sign-in that is not fresh (`account-delete`, a step-up permission, never delegated), and the only administrator while others use the site. Then the same removal as `deleteUser`, recorded as `user-delete` with `self: true`, and the person's own `user-profile` pages go through `PageManager.deleteUserProfilePages`, a system job scoped to that person's pages, never the test-artifact path. That runs before `syncPersonOnDelete`, because finding what a person wrote needs their Person record. Next, still before `syncPersonOnDelete`, their notifications go (`NotificationManager.removeAccount(username, identityId)`, keyed by the identity `@id` read at that point: a notice only they were sent is deleted, a shared one loses them as a recipient, one for every user stays minus their dismissal) and their whole `vaults/{user}` directory goes (`PageManager.removeUserVaults`, a system job; shared folders are untouched) ([#3140](https://github.com/jwilleke/ngdpbase/issues/3140)). A failure in either is logged, counted in the result and never undoes the delete. The audit log and pages they wrote stay. An administrator's delete keeps the profile page, notifications and vaults.

What the person is told: pages they wrote stay, without their account name; security records are kept for a limited time; it cannot be undone. A name typed inside a page's text or title stays as written, and copies in backups stay until they expire. A step of `closeAccess` must work when the caller is the account itself with no roles left, so it carries no permission check of its own; a test pins that.

## Consent

What a user accepted (the site's terms, an add-on's documents) is `ConsentManager`'s ([#1603](https://github.com/jwilleke/ngdpbase/issues/1603); [ConsentManager.md](../managers/ConsentManager.md)). The rules that bind code:

- Record an acceptance only through `consentManager.accept(ctx, scope, seen, how)`, with the request's own context. It refuses a token, a share link and a proxy (a proxy cannot accept for the user represented), asks for `profile-manage`, and has no parameter naming another user: nobody accepts on someone's behalf, an administrator included.
- `seen` is what the user was shown, each document with its version. Never fill it from the current documents on the server: a version that changed while they read must be refused, not recorded.
- `consent-grant` is on-failure refuse and is recorded before the record is stored. No record means no acceptance; never treat a failed acceptance as given.
- The terms prompt is part of sign-in completion (`AuthManager.completeSignIn`), and the consent gate holds the session to it. A new way to sign in that does not end in `completeSignIn` skips the prompt.
- A user with documents to accept learns it from the consent gate, never from a mechanism of your own ([#2027](https://github.com/jwilleke/ngdpbase/issues/2027)): it sets `res.locals.consentNotice` on every page read and the header shows the banner; a held request is refused with `sendApiError` and an `ApiError` carrying `consent` (the prompt's link), so a page or a form POST is redirected to `/consent` and anything else gets the same words and the link as JSON. Throw that `ApiError` the same way if a route ever refuses for consent.
- A delegated credential (agent token, approved app, proxy) is never held by a terms change; only an interactive sign-in asks.
- Saving the recovery words is a consent, not a preference ([#1928](https://github.com/jwilleke/ngdpbase/issues/1928)): scope `recovery-words`, bound to the set of words by `subject` (`recoveryWordsId`). A screen that shows recovery words includes `_recovery-words-consent.ejs`, refuses to finish without `WikiRoutes.recoveryWordsSaved(...) === 'ok'`, and records through `WikiRoutes.recordRecoveryWordsSaved`. Its reminder is a banner (`recoveryWordsNotice`: the home page, `/admin`, `/profile`, `/my/vaults` and the user's encrypted vaults' pages) that holds nothing; never put it behind the consent gate.
- Saving the organization's shared-folders recovery words is the same kind of consent ([#2124](https://github.com/jwilleke/ngdpbase/issues/2124)): scope `shared-folders-recovery-words`, bound to the organization's set of words, and only the admin who was shown them can give it. Its banner (`sharedFoldersWordsNotice`) is for holders of `admin-system` and holds nothing.
- A screen that shows new recovery words proves they were kept before anything is saved, and lets them leave the screen only from the set still waiting ([#2144](https://github.com/jwilleke/ngdpbase/issues/2144)): all 12 typed back (`_recovery-words-typeback.ejs`, `WikiRoutes.typedRecoveryWords`, compared with `sameMnemonic`) beside the tick; Download as a file and Print through `_recovery-words-show.ejs`, each recorded first as `recovery-words-export` (who, which set, how; never the words; on-failure refuse) and answered `no-store` (`WikiRoutes.sendRecoveryWords`, the sheet in `src/utils/recoveryWordsFile.ts`). The store door and the shared folders' words page both do this. Replacing the shared folders' set needs `admin-system` with a fresh sign-in (asked as `config-manage`, the step-up permission Admin → Backup's key pages ask) at the door that makes it and again at the one that saves it, and records the consent again (`how: new-words`).
- A user's consent to be reached at an address ([#2629](https://github.com/jwilleke/ngdpbase/issues/2629)) is in the scopes `channel-signin-link` and `channel-notice`, bound to the address's credentials row id, never the address. A user turns one off only through `consentManager.withdrawOwn(ctx, scope, subject, how)`, which runs `accept`'s checks; `consentManager.withdraw` is for code that removed the subject (an address removed, a STOP reply) and is never called from a route with a user's choice.
- Per-use consents stay with their owners (`OidcManager` for approved apps, `ShareManager` for share links). Read them from there; never copy them into consent records.

## Permissions and policies are configuration

- `ngdpbase.permissions.definitions` is the permission catalog: `{target}-{action}`, target first, hyphen separated. Callers read it live with `ConfigurationManager.getProperty('ngdpbase.permissions.definitions')`; there is no list in code. `UserManager` does not hold the catalog. Each grantable entry carries a `label`, the plain words a user reads; `description` is for administrators and developers. `permissionLabel` / `describeScopes` in `src/utils/permissionCatalog.ts` are the one lookup, and `AuthManager.describeScopes` reads it against the live catalog (#1764).
- `ngdpbase.access.policies` grants permissions to subjects. `hasPermission` resolves through `PolicyEvaluator` over these; a permission that appears in a policy is honoured whether or not anything else names it.
- Roles are lists in `ngdpbase.roles.definitions`, additive, unordered, never gating anything. A role change is a configuration change and is recorded as `config-change`.

__Adding a permission for a new action:__ declare it in the catalog with description, icon and colour; grant it in a policy; ask for it at the door. A catalog entry that only declares an audit event is `"grantable": false` and is never granted ([audit-developer-guide.md](audit-developer-guide.md)). The registry-drift test fails when a permission is declared and checked nowhere, or checked and declared nowhere.

## A media folder never reaches private storage

A media folder (`ngdpbase.media.folders`) must not equal, contain or sit inside the vaults, the legacy `private/` root, the shared-folder storage, or the two private parts of attachment storage: the old private attachments under `{attachments}/private/` (the legacy root, `ngdpbase.attachment.provider.basic.legacyprivateroot`), which the migration leaves behind for a sealed store and reads as a fallback, and the thumbnail cache `{attachments}/.thumbs`, which holds thumbnails of vault images ([#2195](https://github.com/jwilleke/ngdpbase/issues/2195)). The scanner records every file's path, and a path under a vault names its owner, vault id and file name, which would then reach the media index, the skip report and admin notices. `utils/mediaFolderOverlap.ts` holds the one check: `privateStorageRoots` lists the roots as the code resolves them, and `findMediaFolderOverlap` compares real paths, so a symlink, a trailing slash or a case difference does not hide an overlap in the part of a path that exists, and `..` is resolved by the filesystem after any symlink before it (`link/..` is the parent of the link's target). The part of a path that does not exist yet is compared as typed. Three places use it, and a new place that sets or scans media folders uses it too:

- The configuration screen refuses saving an overlapping folder (`MediaManager.checkFolders`). It first resolves `$SLOW_STORAGE`, `${FAST_STORAGE}` and the like as startup reads the value (`ConfigurationManager.resolveValueAs`); when a bare `$VAR` is not set it checks the value as typed, and the startup skip is the guard.
- At startup MediaManager skips an overlapping folder rather than refusing to boot: it logs an error, notifies admins, and marks itself degraded with the reason. The message names the folder by its position in the list and the kind of storage. It never echoes the folder, since one inside a vault would name the owner and the vault, and the message reaches admin notices and their email.
- The scanner (`FileSystemMediaProvider`, `excludedRoots`) never walks a directory under those roots, lists none of it in the skip report, and drops any index entry under them when it loads the index, with that entry's cached thumbnails. Its log names the root, not the directory it skipped.

## Secrets in configuration

A secret in configuration is a `$NAME` reference to an environment variable, at the top level of a key or anywhere inside a map or list, and it is declared `secret` in `ngdpbase.config.sensitive-values`, by key or by a path with `*` for a map key ([#1889](https://github.com/jwilleke/ngdpbase/issues/1889)). The rules, and every place a value is shown and so hidden, are in [configuration-developer-guide.md](configuration-developer-guide.md#standing-rules). Two that bind code:

- Show, log or record a configuration value only through `utils/sensitiveValues.ts` (`shownValue` for a viewer; `hideDeclaredPaths` with `NO_SECRETS` for an admin screen, a log line or an audit record). A new screen or record that renders a value with neither leaks what a path entry names.
- `getUnresolvedProperty` returns the reference, not the secret. Use it only to check that a secret is a reference; a literal secret comes back as itself.

## Addons

An addon's `config/default-config.json` is a layer of the configuration merge, between the shipped defaults and the operator's custom file, folded in when `ngdpbase.addons.<slug>.enabled` is true. The author's copy of the recipe — declare a permission, grant it in a policy with its own `id`, check it with `hasPermission` / `canAccess` — is [Permissions](addons-developer-guide.md#permissions). The file, the merge, and where the operator overrides it are [Configuration](addons-developer-guide.md#configuration). Do not append to a role's `permissions` array from an addon: a plain array replaces wholesale on merge; a policy with its own `id` merges by id. An addon never names a role. Bundled and external addons are treated alike; discovery follows `ngdpbase.managers.addons-manager.addons-path`.

An add-on runs in the process and is handed the engine, so a name it gives a core method is no proof of who it is. A power only core may hold cannot hang on the caller's name: put it behind a private method (`#name`) that only core's own code reaches, and have the public method refuse it from every caller. An ICE receiver's `writesEncrypted` (its uploads run in the request with the user's unlocked key, and its imports are confidential) is set only for core's own receivers, through `ImportManager`'s private `#registerReceiver`; the public `registerReceiver` refuses it whatever owner is named, `core` included ([#2179](https://github.com/jwilleke/ngdpbase/issues/2179)). Copy what the caller gives once and check and store the copy: an add-on's object can answer a second read differently, through a getter.

## Checklist for a new route or manager method

- 1 The handler asks `hasPermission` or `canAccess` for the permission the action *is*. If no permission means that, add one to the catalog; do not borrow a role name.
- 2 The context is forwarded, not rebuilt. Addon API routes use `ApiContext.from(req, engine)`.
- 3 The refusal answers 401 or 403 by `isAuthenticated`, after policy. A signed-out write never reaches the route unless the route is on the [signed-out write list](#a-signed-out-write-is-refused-before-any-route-runs); do not add to it for a route that asks a permission a signed-out caller never holds.
- 4 The action's audit event exists, is declared on its permission entry's `audit` block in `ngdpbase.permissions.definitions` ([#1638](https://github.com/jwilleke/ngdpbase/issues/1638)), and is emitted at the manager door — see [audit-developer-guide.md](audit-developer-guide.md).
- 5 Tests: refused by policy, allowed by policy with the subject's role name saying otherwise, and the audit record written. Sabotage each once.

## How you know you are done

- `npm run lint:permission-subject`
- `npm run lint:page-door`
- `npm run lint:signed-out-writes`
- `npm run lint:http`
- `npm run lint:csrf`
- `npm run lint:addons`
- `npm run check:addon-load`
- `npm test -- src/__tests__/permission-registry.invariant.test.ts src/routes/__tests__/WikiRoutes.permissionGates.test.ts`

The `lint:*` commands above run in `lint`, `lint:ci` and the pre-commit hook. `npm run check:addon-load` does not; run it after a build when an add-on import changes. The permission tests are `npm test`.

## Security posture: principles and decisions

Absorbed from the separate security posture document, which #1850 retired: this guide is the single source of truth for security rules. Each principle and decision keeps its id (P1, P2, D1–D25), so older references by id still resolve here.

Where a decision has an operational half — how to configure it, how to verify it, how it fails — that lives beside it and is linked from the decision: transport and TLS are in [platform/ngdpbase-and-TLS.md](../platform/ngdpbase-and-TLS.md).

This section records __decisions and their reasons__. The exploratory design that preceded it lives in [planning/security-profile.md](../planning/security-profile.md); where the two disagree, this section wins and the older document is to be corrected. Tracked by [#1137](https://github.com/jwilleke/ngdpbase/issues/1137).

## Guiding Principles

Standing rules that inform the decisions below rather than being decisions themselves. A decision answers "what did we choose here"; a principle answers "what shape should the next choice take".

### P1 — Every security-relevant call carries a context

__Any entry point that makes an authorization decision, writes an audit record, or acts on someone's behalf takes a context — mandatory and positional. Below that line, pure computation takes data.__

__Why the line is drawn there.__ Every permission and attribution defect found on 2026-09-02 traced to the same shape: a call that could not carry provenance, so provenance was lost.

| Where | The call | What was lost |
| --- | --- | --- |
| [#1164](https://github.com/jwilleke/ngdpbase/issues/1164) | `hasPermission(username: string, …)` | the parameter had nowhere to put `viaToken`, so the agent-token scope ceiling was __structurally unable to run__ — 17 route sites |
| [#1173](https://github.com/jwilleke/ngdpbase/issues/1173) | `ApiContext.from()`, `ParseContext` | both rebuilt a three-field subject and dropped `viaToken`, so every addon API route using `ctx.requirePermission()` bypassed the ceiling |
| [#631](https://github.com/jwilleke/ngdpbase/issues/631) | `enqueue(jobId)` | no actor at all — `WikiRoutes` logged `Page reindex requested by: jim` on one line and threw the name away on the next |

One cause, three surfaces, found three different ways. __A parameter that cannot carry provenance guarantees provenance is lost__, and no amount of care at call sites repairs that: #1164 was reported as twelve sites, the compiler found seventeen, and `AttachmentManager` bypassed the ceiling while passing an object.

This is the two-code-paths rule from [planning/Security-auditing.md](../planning/Security-auditing.md) in its general form — *"a flag that gates a mechanism creates two code paths, and the weak one is what everybody runs."* An optional actor parameter is that flag, and the weak path is the one where it is omitted.

__Mandatory and positional, not an optional `opts` bag.__ Optional is what makes omission the easy path, and a default actor is a decision made by nobody. Note the specific hazard: a permissive system principal — `roles: ['system', 'All']` — introduced to satisfy a mandatory parameter would be a new bypass of exactly the kind this principle exists to prevent, holding rights no token could be minted with and passing the ceiling cleanly because it carries no `viaToken`. `jobContextFromSystem(reason)` resists that by requiring a stated reason rather than supplying a role. What [#631](https://github.com/jwilleke/ngdpbase/issues/631) settled (operator, 2026-09-03) splits the two halves of that hazard: __identity__ is a name the environment owns (`NGDPBASE_SYSTEM_USER`, refused at boot when unset, reserved in the user store so no user can hold it), and __authority__ is `ngdpbase.system.roles` — `admin` as shipped — resolved through policy at the moment of each decision, never carried in a context. The hazard was never the word in a roles array; it was a principal nobody named and a grant that rode along where a caller could widen it. See [bootstrap-methodology.md](../bootstrap-methodology.md#the-system-principal).

__Why the rule is scoped rather than universal.__ "Every call" would include pure computation — a formatter, a record builder, a path normalizer — where the context is a parameter nothing reads. A parameter nothing reads is one that gets passed `null` or a placeholder, and once it is routinely fake the word "mandatory" stops carrying information and reviewers stop looking at it. The rule would then have recreated the two-code-paths problem inside its own fix. Scoping it to calls that decide, record, or act keeps every site meaningful.

__Forward the context you were given; never rebuild one from its fields.__ A reconstructed `{ username, roles, isAuthenticated }` type-checks perfectly and silently carries no token — the #1173 defect. `scripts/check-permission-subject.ts` rejects inline subject literals for that reason, and per the scoping lesson in [#1177](https://github.com/jwilleke/ngdpbase/issues/1177) it is scoped to where the property must hold rather than to where the last bug was found.

__Identity and provenance travel; authority does not.__ A context carries who acted and from what origin. It does not carry resolved roles, because a job enqueued at 09:00 and running at 09:12 must not authorise against 09:00's roles. Same reasoning `app.ts` gives for agent tokens: roles are resolved live per request, and a token never carries a snapshot.

__The one exception is a lookup, and it has its own name.__ Asking "does this named user hold this permission?" involves no request and no token to drop. That is `PolicyDecisionPoint.userHoldsPermission(username, action)` — deliberately distinct from `hasPermission`, so route code cannot reach it by accident.

__What this rules out.__ Ambient propagation — a process-global request slot, or `AsyncLocalStorage`. The global form was removed as dead surface in [#1132](https://github.com/jwilleke/ngdpbase/issues/1132). `AsyncLocalStorage` is a sounder implementation of the same idea and is still refused here, because it shares the property that made the global wrong: the call site does not show what identity it runs under, so a missing context is invisible at review rather than a compile error. Threading costs more churn and is worth it.

__Surfaces narrowed under this principle so far__ (the compiler does the search — narrow the type, fix what it finds): `hasPermission` ([#1164](https://github.com/jwilleke/ngdpbase/issues/1164)); `PermissionSubject`'s three fields required ([#1212](https://github.com/jwilleke/ngdpbase/issues/1212)); the boot and timer paths ([#1197](https://github.com/jwilleke/ngdpbase/issues/1197), [#1196](https://github.com/jwilleke/ngdpbase/issues/1196)); `ConfigurationManager.setProperty` / `resetToDefaults` and `BackupManager.updateAutoBackupConfig` take an `ActorContext` — `PermissionSubject | JobContext`, in `src/context/ActorContext.ts` — and the request subject now carries `ipAddress`, so a manager records the address from the context it is handed rather than from a second parameter (#1179, first slice; eighteen call sites, thirteen of which had been recording `system`); `UserManager.createUser` / `updateUser` / `deleteUser` / `assignRole` / `removeRole` / `searchUsers` take the same `ActorContext` in place of the optional `AuditActor` bag, so an account write cannot be recorded as `unknown` and an identity provider that provisions an account says so in a `JobContext` reason rather than a literal `'system'` (#1179, second slice; `jobContextFromRequestWithReason` exists for the act inside a request that has no subject of its own yet — self-registration, provisioning, a sign-in refreshing its statistics); `AttachmentManager.uploadAttachment` / `deleteAttachment` / `updateAttachmentMetadata` / `updateAssetMetadata` take the context positionally — it was an optional `options.context` that fell through to a fail-closed check and an `unknown` record — and `ImportOptions.actorContext` is required, so the import door cannot be reached without the importer's own subject (#1179, third slice); `BackupManager.createBackup(ctx, options)` and `AuditManager.restartAuditChain(reason, ctx)` / `BaseAuditProvider.restartChain` take the context — the backup took an optional actor bag, the chain restart a bare name — and `jobContextFromOperator` gives a command-line operator an origin of its own (#1179, fourth slice); `CommentManager.addComment(pageUuid, ctx, content)` / `deleteComment(pageUuid, commentId, ctx)` take the subject and record `comment-create` / `comment-delete` — the first of the rank-E doors, where the record is what makes the context a parameter something reads ([#1232](https://github.com/jwilleke/ngdpbase/issues/1232)); `FootnoteManager`'s five writes — add, import, transfer, update, delete — take the subject and record `footnote-edit` with the action, one record per transfer rather than one per definition, and a dry run records nothing ([#1233](https://github.com/jwilleke/ngdpbase/issues/1233)); `AddonsManager.saveProfileSections(ctx, body)` and the addon hook `saveProfileSection(ctx, body)` hand an addon the subject, not a name — the one place the host itself did the flattening ([#1234](https://github.com/jwilleke/ngdpbase/issues/1234)); `NotificationManager.dismissNotification(id, ctx)` takes the subject for a uniform door — it records nothing, because a dismissal hides a banner from the dismisser and nothing else, and that decision is written here so the door is not mistaken for a boundary ([#1235](https://github.com/jwilleke/ngdpbase/issues/1235)); `ImportOptions` carries one identity — the `actor?: string` and `actorIsSystem?` that rode beside `actorContext` are gone, and the run summary's actor, `isSystem` and `origin`, the page's `editor` and its `author` fallback all derive from the context ([#1236](https://github.com/jwilleke/ngdpbase/issues/1236)).

Tracked by [#1179](https://github.com/jwilleke/ngdpbase/issues/1179).

### P2 — Allow and deny are permissions, not authentication or roles

__The only allow/deny for a request is `hasPermission` (capability) or `canAccess` (this page). `isAuthenticated` classifies the failure. `hasRole` is a membership lookup about a named user, never authority of this context.__

P1 says identity and provenance travel and authority does not: a context carries who acted and from what origin; it does not carry a snapshot of roles, and a token never does. This principle is that half applied to the door. If the door reads `isAuthenticated` or `hasRole`, the ceiling P1 exists to carry has nothing to enforce.

__A role on the delegator is not authority of the delegate.__ A token (or any other delegated credential) is not the user. It is a slice of permission the user handed to something else. The owner can still hold `admin`; this request only holds `page-read`. `hasRole('admin')` on that request answers a question about the user, not about this acting credential. `hasPermission` already refuses scopes the token does not have (`UserManager.ts`, the `viaToken.scopes` ceiling). `hasRole` never looks at `viaToken` — it reads `userContext.roles`, which are the owner's. That is the ceiling in reverse.

Display is the same defect. Showing an Admin link because the owner has the role, on a request that only has `page-read`, authorizes the UI from the wrong principal.

| Check | What it answers | Valid as allow/deny? |
| --- | --- | --- |
| `isAuthenticated` | A session exists | No. Identity is not authority. [#1178](https://github.com/jwilleke/ngdpbase/issues/1178): a `page-read` token is authenticated and could mint `page-delete`. Honest use: 401 vs 403, and login vs register chrome. |
| `hasRole('admin')` | The named user carries that string | No, for this request. Roles are membership, resolved live. A role check skips PolicyEvaluator, deny policies, and the token ceiling. Honest use: `RoleManager.hasRole(username, role)` as a lookup about somebody else, the same shape as `userHoldsPermission`. |
| `hasPermission('admin-system')` | May this principal do this action, now | Yes. Policies, inactive users, `All` / `Authenticated` expansion, and the token ceiling meet here. |
| `canAccess('edit')` | May they do it on this page | Yes. Same door, plus ACL / audience. |

Anonymous access is a permission too (`page-read` held by `anonymous` / `All`), not “skip the check because nobody is logged in.”

__What this rules out.__ `requireAuthenticated()` or `if (!currentUser.isAuthenticated)` as the allow. `hasRole('admin')` / `requireRole('admin')` as a route or plugin gate, including “cheap” chrome. `WikiContext.userHasRole` on a request that carries `viaToken`. Any path that would have been `hasRole('admin')` and is now a mutation — those are already being moved to a permission ([#1034](https://github.com/jwilleke/ngdpbase/issues/1034)) because a role name is invisible to the evaluator and to the ceiling.

This is the direction, and since 2026-09-04 the state of `src/routes`: no route in `WikiRoutes.ts` decides allow or deny by role name, and a static test holds it there. The first two gates removed under this principle were `AttachmentManager.checkPermission` and `UserManager.requirePermissions` (2026-09-03, with [#631](https://github.com/jwilleke/ngdpbase/issues/631)'s system principal, which the attachment gate had been refusing before policy was asked). Still standing: the role-name gates in addon routes and in a few plugins and services, and the `isAuthenticated` pre-checks that run ahead of policy.

Since 2026-09-05 the state of `src/` is: no role-name gate outside the evaluator and the named-user lookups (`src/__tests__/roleNameGates.test.ts` holds it), and no `isAuthenticated` allow in `WikiRoutes.ts` — every former one asks a permission through `permitted()`, and `refuse()` is the one place the flag is read, to choose 401 / a login redirect over 403 (`WikiRoutes.permissionGates.test.ts` holds it). Three permissions were added for the routes that named none: `profile-manage` and `comment-create` on one `Authenticated` policy, and `token-mint` for editors and admins, which a token can never carry as a scope. The picker's user search ([#694](https://github.com/jwilleke/ngdpbase/issues/694)) asks `search-user`, granted on the same `Authenticated` policy, so no session-flag scope choice remains. The views ask the same questions through `can(permission)` from the common template data rather than `currentUser.roles.includes('admin')`; the two reads left are a badge naming a membership and a count of accounts holding a role. `scripts/check-permission-gates.ts` (`npm run lint:gates`, on the pre-commit hook) holds all of `src/`, `addons/` and `views/` there, with every remaining read listed beside its reason.

Tracked by [#1198](https://github.com/jwilleke/ngdpbase/issues/1198), which carries the count of gates still standing.

## Decisions

### D1 — "Security posture" is the official term

The set of security-related settings an instance is running is its __security posture__. That is the name used in documentation, the admin UI, issues and commit messages.

Consequence to resolve: `AuditManager.getAuditPosture()` already uses the word for what auditing currently *does* (provider, degraded, reason). That usage is compatible — it reports actual state, which is what a posture is under D2 — but the naming should be reconciled when [#1146](https://github.com/jwilleke/ngdpbase/issues/1146) generalises it. The operational inventory of those capabilities is [audit-developer-guide.md](./audit-developer-guide.md).

__Issues:__ [#1146](https://github.com/jwilleke/ngdpbase/issues/1146) __landed 2026-09-01__ as recommendation content. No general report was built: D2 and [#1145](https://github.com/jwilleke/ngdpbase/issues/1145) satisfy rule 3 structurally, so the name D21 rejected never needed a replacement.

### D2 — There is one posture: the active one

An instance has __one security posture__, and it is the settings it is actually running. There is no catalogue of selectable posture objects and no preset layer.

`baseline`, `hardened` and `regulated` are __documented recommendations__ — value sets this project publishes as advice for a deployment shape. They are prose and tables, not configuration objects. An operator reads the one matching their situation and is accountable for setting their instance to their own requirements.

The comparison is against the last booted security posture to detect and audit changes to the security-posture.

This is a deliberate reversal of the preset model in the planning document, and the simpler thing is the better thing here:

- A preset that supplies values invisibly is a second source of truth for every key it touches. The settings are then partly explicit and partly implied by a label, and telling which is which requires knowing the preset.
- Naming a posture is a claim. `profile: "hardened"` asserts a property of the deployment that the label itself cannot establish — the same objection that rules out `hipaa` and `pci` as values, applied one level up.
- Accountability lands where it belongs. The instance does not assert a posture on the operator's behalf; it shows them what they are running.

Rule 3 of the planning document — *the instance publishes what it demonstrates, not the label it selected* — is satisfied structurally under D2 rather than needing a mechanism, because there is no label. What the operator sees is the settings themselves.

__Issues:__ Tracked by [#1144](https://github.com/jwilleke/ngdpbase/issues/1144) — __landed 2026-09-01__. `ngdpbase.security.profile` is gone from the shipped config and has no consumers left.

### D3 — The posture is a view over security-related settings

The posture is a __curated set of existing configuration keys__, surfaced together because they determine the instance's security properties:

```json
"ngdpbase.session.secure": false
```

Each item is an ordinary key with its own shipped default, read by live code. The posture adds no resolution step and changes no value on its own — it decides which settings are presented as one subject, and shows what each is currently set to.

An item is always a key that already exists. This is what makes rule 5 of the planning document — *never declare a control whose mechanism does not exist* — a check rather than an aspiration: every item must name a key present in `config/app-default-config.json`, verifiable at boot instead of by review.

__Issues:__ Tracked by [#1145](https://github.com/jwilleke/ngdpbase/issues/1145) — __landed 2026-09-01__.

### D4 — Items are addable and removable

The set is not fixed. An operator adds a key to their posture or removes one, so the view reflects what they consider security-relevant for their deployment.

Removing an item removes it from the __view__, never from the configuration. The key keeps whatever value it has; it simply stops being presented as part of the posture. This is the reason removal is safe here and would not have been under a preset model, where dropping an item silently changed the effective value.

__Issues:__ Tracked by [#1145](https://github.com/jwilleke/ngdpbase/issues/1145) — __landed 2026-09-01__.

### D5 — The posture is edited in the admin dashboard

A collapsible __Security Posture__ section on the admin dashboard lists the active posture's items with their current values, and lets an operator add or remove items.

__Issues:__ Tracked by [#1145](https://github.com/jwilleke/ngdpbase/issues/1145) — __landed 2026-09-01__.

### D6 — Restart requirements are per item, and the UI must say so

Changing a posture item does not uniformly require a restart. `ConfigurationManager.setProperty()` writes to both the merged config and `app-custom-config.json` immediately, so a subsequent `getProperty` sees the new value at once — but whether that reaches the running behaviour depends on when the consumer reads it.

Both kinds exist among the settings a posture would cover:

| Setting | Read at | Effect of a change |
|---|---|---|
| `ngdpbase.application.registration` | per request, inside the auth providers | live |
| `ngdpbase.session.secure` | boot — `app.ts:467`, when the session middleware is constructed | needs a restart |
| `ngdpbase.audit.on-failure` | boot — `AuditManager.loadProvider()` | needs a restart |
| `ngdpbase.security.egress.*` | boot — `resolveEgressPolicy()` at `app.ts:298` | needs a restart |

So the honest answer is neither "yes" nor "no": a posture is a mix, and an operator who changes `session.secure` and sees the dashboard report the new value has been told something untrue until they restart.

__The ingredient declares whether it needs a restart.__ The posture entry carries a `restart` flag beside its `group` (D16), and the section marks those items when their value is changed.

The TLS keys are the same shape and are read at boot for the same reason — see [platform/ngdpbase-and-TLS.md](../platform/ngdpbase-and-TLS.md) for the transport side of this.

A comparison between the running process and the configuration was considered and rejected as over-built. It needs either a boot snapshot, which reports a false restart-pending for the ingredients whose consumers re-read live — `LoginThrottle.ts:73` and `SimpleRateLimiter.ts:47` both replace their options at runtime for exactly that reason — or every consumer publishing the value it applied, which is instrumentation in every subsystem to produce a flag that a maintainer can simply write down. If a consumer later changes when it reads, the flag is updated in the same commit.

This is the same failure shape as [#1147](https://github.com/jwilleke/ngdpbase/issues/1147), where the maintenance-mode toggle and the config key disagree about what is in force. A posture view whose values do not match the running system would be that bug with a wider blast radius, so the per-item marking is not polish — it is the feature working.

__Issues:__ Tracked by [#1145](https://github.com/jwilleke/ngdpbase/issues/1145) — __landed 2026-09-01__.

### D7 — `ngdpbase.security.profile` is removed

With one active posture (D2) there is nothing for a profile value to select, so `baseline` and `hardened` are meaningless __as configuration values__ and the key goes.

The words are not meaningless — they remain the names of the recommended value sets in D2. What disappears is the key whose value chose between them, and the idea that an instance declares one.

It is not renamed either. `ngdpbase.security.posture` (D15, D16) is a different key of a different type doing a different job — an object naming the active posture's ingredients, not a string selecting a preset. Reading it as a rename would carry the preset idea forward under a new name, which is exactly what D2 removed.

Its two consumers, recorded below, are handled differently because only one of them was a preset:

- __The auditing default and its divergence warning are deleted__ (`AuditManager.ts:364-382`). `ngdpbase.audit.on-failure` keeps its shipped `continue` and is set explicitly by an operator who wants `refuse-boot`. Nothing is lost: as recorded below, the preset half was already unreachable in a stock install, and an operator who had set the key explicitly keeps exactly the value they set.
- __The egress conflict behaviour is not a preset and is re-homed, not deleted.__ It decided whether a contradictory CIDR configuration stops the boot. D8 answers it: nothing stops the boot, because the firewall convention resolves every case except a malformed range, which D9 handles.

__Issues:__ Tracked by [#1144](https://github.com/jwilleke/ngdpbase/issues/1144) — __landed 2026-09-01__. Its second consumer, [#1133](https://github.com/jwilleke/ngdpbase/issues/1133)'s egress reconciliation, was re-homed rather than deleted — see D8.

### D8 — Egress conflicts resolve by firewall convention, and none of them is fatal

[#1133](https://github.com/jwilleke/ngdpbase/issues/1133) already chose the convention: overlaps resolve by __longest prefix match__ — the routing rule, because the values are routes — with explicit entries beating built-in defaults at equal length. General overlaps are therefore not conflicts and `reconcilePolicy()` does not flag them.

The three cases it does flag are the ones longest prefix cannot decide, and two of them have standard answers rather than needing an operator:

| Case | Resolution |
|---|---|
| An allow entry intersects the mechanism (loopback, link-local, multicast, Teredo, IPv4-compatible and IPv4-translated IPv6, and the other special-purpose ranges) | Unsatisfiable at any prefix length — the mechanism is absolute. Drop the entry, log it. |
| A range appears verbatim in both lists | A prefix-length tie. __Deny wins__, the default-deny bias every firewall applies. Log it. |
| A range does not parse as CIDR | No prefix to compare. See D9. |

The tie break was a behaviour __change__, not just a re-homing. Previously a range in both lists was dropped from __both__, so the operator's stricter statement was discarded along with the looser one and the range fell back to the built-in defaults. Now the deny survives.

__No case refuses to start the instance.__ That was the profile looking for a job, and it is not the convention: `iptables` rejects a bad rule and keeps the chain, and the Kubernetes API server rejects an invalid NetworkPolicy while the other policies keep applying. Neither takes the workload down.

__Issues:__ Tracked by [#1144](https://github.com/jwilleke/ngdpbase/issues/1144) — __landed 2026-09-01__; the behaviour re-homed came from [#1133](https://github.com/jwilleke/ngdpbase/issues/1133). The malformed-CIDR case it defers to D9 is [#1152](https://github.com/jwilleke/ngdpbase/issues/1152), which is now the only thing standing between a malformed deny rule and it silently not applying.

What an empty list does, and when to set a value, is [Allowed ranges](#allowed-ranges).

### Allowed ranges

Operational half of D8 and [#1133](https://github.com/jwilleke/ngdpbase/issues/1133). `ngdpbase.security.egress.allowed-ranges` is a CIDR list, not a URL list. Empty is the shipped default, and it is the right setting for an instance that only fetches the public internet.

With `allowed-ranges: []` (what ships):

| Destination | Result |
| --- | --- |
| Public internet (`https://example.com`, a public feed, a CDN) | Allowed |
| RFC1918 / CGNAT / IPv6 unique-local (`10/8`, `192.168/16`, `fd00::/8`, …) | Refused |
| Loopback, link-local (incl. `169.254.169.254`), multicast, Teredo, `192.0.0.0/24`, `198.18.0.0/15`, `64:ff9b:1::/48`, IPv4-compatible IPv6 (`::/96`), IPv4-translated IPv6 (`::ffff:0:0:0/96`), `100::/64`, site-local `fec0::/10`, `2001:2::/48` | Always refused — an allow entry cannot open these |

NAT64 (`64:ff9b::/96`), 6to4 (`2002::/16`) and IPv4-mapped (`::ffff:a.b.c.d`) addresses are judged by the IPv4 address they carry. A `denied-ranges` entry is checked against the address as written as well as that IPv4 address, so `64:ff9b::/96` or `2002::/16` closes the whole prefix; to open one for a LAN, allow the IPv4 range it reaches, not the prefix.

Set the key only when this process must reach __private infrastructure__: a LAN sist2, an internal Elasticsearch, a NAS. Then put the __narrowest prefix that is actually needed__, not `0.0.0.0/0` and not all of `10.0.0.0/8`.

A home instance on `192.168.0.0/24` that must reach sist2 or Elasticsearch on that segment:

```json
"ngdpbase.security.egress.allowed-ranges": ["192.168.0.0/24"]
```

It belongs in __this instance's__ custom config, not in shipped `app-default-config.json`. It lets this process fetch `http://192.168.0.10:4090` and `:9200`. It still refuses `localhost` / `127.0.0.1`, link-local, and every other private range.

Bounds:

- `/24` opens the whole segment, not only `.10`. If nothing else on that LAN should be reachable from the app, `192.168.0.10/32` is tighter.
- The key is `restart: true` — change it, then `./server.sh restart`.
- IPv6 unique-local is still denied unless you add that prefix too.
- Do not set a dummy or overly broad list “to have a value.” That weakens the default-deny.
- Do not set it hoping to allow `http://localhost:…` — that hostname and address are mechanism, not policy ([#1186](https://github.com/jwilleke/ngdpbase/issues/1186)).
- The Elasticsearch client is under the same policy since [#1188](https://github.com/jwilleke/ngdpbase/issues/1188) — the search provider's `ngdpbase.search.provider.elasticsearch.url` and the addon's `es-url` alike. Before that the SDK opened its own sockets, unseen by the boundary check, and a loopback or RFC1918 node worked whatever the lists said.

### D9 — A fatal configuration entry boots into maintenance mode, not a dead process

A malformed CIDR is the one case with no safe silent resolution. Dropping a malformed __allow__ entry fails closed and is harmless. Dropping a malformed __deny__ entry fails __open__: the operator wrote a restriction, it silently did not apply, and nothing looks wrong.

So it must stop the instance from serving — but *refusing to boot* is the wrong way to stop it, because it leaves the operator hand-editing JSON on disk, which is the worst place to repair a security setting.

Instead the instance __boots into maintenance mode__, shows a notice naming the fatal entry, and links to the admin screen that fixes it. Non-admin traffic gets the maintenance page; the operator gets in and repairs the value. The egress boundary is still enforced throughout, from the built-in defaults and whichever entries did parse, so the degraded state is not an exposed one.

Two defences, in order:

1. __The admin UI validates on save.__ Malformed CIDRs and verbatim duplicates are caught at the point of entry and never reach the configuration. This is the path that matters, because it is how an operator normally edits.
2. __The boot check is the backstop__ for a hand-edited `app-custom-config.json`, which is the only remaining way in.

What this requires, established from the code rather than assumed:

- __`app.ts:317` currently calls `process.exit(1)`__ when engine initialisation throws, and the egress fatal path throws. Routes, the admin screens and the maintenance middleware are all registered *after* that block, so today nothing survives to serve a notice. A fatal *configuration entry* has to be distinguished from an engine crash and must not throw.
- __The initialisation gate at `app.ts:253` is the wrong mechanism__ — its bypass list has no `/admin` or `/login`, so it locks out the very administrator who would fix the problem. The admin maintenance middleware at `app.ts:713` already has the right shape: it passes `/admin`, `/login` and `/logout` through and serves everyone else the maintenance page.
- __This depends on [#1147](https://github.com/jwilleke/ngdpbase/issues/1147).__ Maintenance mode currently has two sources of truth and its toggle does not survive a restart. Adding a third trigger to a mechanism with an open P1 defect would build on the defect, so #1147 lands first.

__Issues:__ Tracked by [#1152](https://github.com/jwilleke/ngdpbase/issues/1152) — __landed 2026-09-01__, on top of [#1147](https://github.com/jwilleke/ngdpbase/issues/1147).

### D10 — Startup failures are gated into survivable and fatal

`app.ts:317` currently treats every initialisation failure the same way: `process.exit(1)`. A mistyped CIDR and an unreadable data directory produce the identical outcome, which is a process that is gone and an operator with no route back except the filesystem. A gate replaces it.

__The test: can an administrator repair this through the admin UI?__

- __Survivable__ — the instance boots into maintenance mode, states what is wrong, and links to the screen that fixes it. Non-admin traffic gets the maintenance page. This covers bad configuration *values*: a malformed CIDR (D9), an out-of-range number, an unusable provider selection.
- __Fatal__ — `process.exit(1)`, because the machinery needed to serve the repair UI is itself unavailable. That means `ConfigurationManager` (there is nothing to read or write), or the user and session layer (nobody can authenticate to perform the repair), or the data directory being unreadable.

The distinction is not severity. A malformed deny rule is serious — D9 keeps the instance from serving because of it. The distinction is __whether stopping the process helps__, and it only helps when the process cannot offer a way out.

__Most of this already exists.__ `app.listen()` runs at `app.ts:279`, *before* engine initialisation, and the gate at `app.ts:253` serves the maintenance page while `engineReady` is false. A serving-but-not-ready instance is already the architecture; `process.exit(1)` discards it. What is missing is a survivable-failure state that keeps the process alive, and an `/admin` and `/login` bypass on that gate so the repair path is reachable — the admin maintenance middleware at `app.ts:713` already has the bypass shape to copy.

__Issues:__ Tracked by [#1152](https://github.com/jwilleke/ngdpbase/issues/1152) — __landed 2026-09-01__.

### D11 — `audit.on-failure: refuse-boot` folds into the survivable path

An audit provider that is configured and cannot be used is the same shape as a malformed CIDR: an operator's mistake, repairable through the admin UI. It takes the D10 survivable path.

The guarantee is unchanged — an instance whose auditing is broken serves nobody — but it is delivered by maintenance mode instead of by a dead process, so the provider can be fixed without filesystem access. `AuditManager.loadProvider()` stops throwing into the fatal catch and raises a survivable configuration failure instead.

__The value name was reviewed and kept__ — see D14. `engineReady = false` means the boot did not complete, so `refuse-boot` still describes what happens.

__Orchestration is preserved by readiness, not by exiting.__ The concern with folding this in was that an operator setting `refuse-boot` may mean *the process must not exist*, as a signal to a supervisor. The health split at `app.ts:209` and `app.ts:221` already answers that: liveness deliberately checks nothing and reports a wedged process only, while readiness returns 503 to pull an instance out of rotation without terminating it. A configuration-blocked instance reports not-ready, and an orchestrator withholds traffic exactly as it would from a dead one.

It is also strictly better than exiting under a supervisor. A process that exits on a bad config value restarts, fails identically, and restarts again — `CrashLoopBackOff` under Kubernetes, an endless respawn under pm2 — and the operator never gets a running instance to repair it with. Nothing about that loop reaches the admin UI.

__Issues:__ Tracked by [#1152](https://github.com/jwilleke/ngdpbase/issues/1152) — __landed 2026-09-01__.

### D12 — Configuration-blocked is `engineReady = false`

A survivable configuration failure sets `engineReady` to false, which puts the instance into maintenance mode through the gate that already exists at `app.ts:253`. No new serving mechanism is invented, and the instance reports not-ready.

This works with the current control flow: `engineReady = true` is set at `app.ts:806`, at the very end of setup and *after* routes are registered. So an instance can have its admin routes mounted while the flag is still false — which is what makes a repair path possible at all.

Two changes are required, and without them this state locks the operator out rather than letting them in:

- __The gate must distinguish why it is not ready.__ Its bypass list (`app.ts:255-260`) covers static assets only — no `/admin`, no `/login`. That is correct while the engine is genuinely still initialising, because the managers behind those screens are not up yet; it is wrong when the engine finished and a configuration *value* is the problem, because then the screens work and the operator needs them. The flag therefore carries a reason: __starting__ blocks everything as it does today, __configuration-blocked__ passes `/admin`, `/login` and `/logout` the way the admin maintenance middleware at `app.ts:713` already does.
- __Readiness must learn about it.__ `/health/readiness` (`app.ts:221`) does not read `engineReady`; it reads `engineRef` and then checks the page provider and data directory. `engineRef` is assigned at `app.ts:290`, immediately after `initialize()` returns, so a configuration-blocked instance would otherwise pass every check and report ready while serving nobody. The blocked state has to fail readiness explicitly.

__Why not-ready is right on its own terms.__ Readiness answers "can this instance serve traffic". A configuration-blocked instance cannot, so reporting ready would be a false statement about the running system — the same defect class as [#1079](https://github.com/jwilleke/ngdpbase/issues/1079), where an instance that redirected everything read as healthy. The signal describes reality; that is the whole reason it exists.

The repair UI is served by the instance at its own address, which is all ngdpbase controls. Whatever sits in front of it decides what it routes there, and that is the deployment's business — see D13.

__Amended by [#1906](https://github.com/jwilleke/ngdpbase/issues/1906) (operator, 2026-10-19).__ The blocked state is no longer a value of `engineReady`: it is `engine.maintenance`, the one maintenance door every manager enters, and the gate asks it per request (`initialisationGate` in `src/utils/startupState.ts`). `engineReady` now means only that the boot finished. What D12 requires is unchanged: while a failure holds, everything but `/admin`, `/login` and `/logout` is refused, administrators included, and `/health/readiness` reports not-ready, with only the visitor message. What it adds: a reason that leaves reopens the site without a restart, and no reason is shown to visitors, configuration reasons included.

__Issues:__ Tracked by [#1152](https://github.com/jwilleke/ngdpbase/issues/1152) — __landed 2026-09-01__. Depends on [#1147](https://github.com/jwilleke/ngdpbase/issues/1147) — __landed 2026-09-01__.

### D13 — Deployment methodology does not influence the design

The design is decided on its own merits. How an instance happens to be deployed is not an input to it.

ngdpbase accommodates __bare-metal__ and __Docker container__ deployments. It does not shape a behaviour around what a particular orchestrator, proxy or load balancer does with the result — the instance reports what is true about itself and serves what it is asked for at its own address, and infrastructure in front of it is that deployment's concern.

This rule was written because the reasoning above had already broken it: D12's choice of not-ready was being argued from what a Kubernetes Service does with an unready pod, which is an argument about someone's cluster rather than about ngdpbase. The correct justification is that a blocked instance cannot serve, so reporting ready would be untrue. That holds identically on bare metal, in Docker, and anywhere else.

The corollary is that a deployment-specific limitation is not a reason to weaken a correct behaviour. If a topology cannot reach an instance that is honestly reporting not-ready, that is solved in that topology's own configuration, not by making the instance lie.

The live consequence: an instance either terminates TLS itself or sits behind something that does, and __no key names which__. It cannot — nothing on the machine can verify what sits in front of it. Both shapes, and what changes between them, are in [platform/ngdpbase-and-TLS.md](../platform/ngdpbase-and-TLS.md).

__Issues:__ A standing design rule rather than a unit of work. No issue.

### D14 — `refuse-boot` keeps its name

`ngdpbase.audit.on-failure` keeps `continue` and `refuse-boot` as its values. No rename.

The name is still accurate under D12 (and its #1906 amendment: the blocked state is held in `engine.maintenance` rather than `engineReady`, with the same effect). `engineReady = false` means the boot did not complete — the instance refuses to finish booting and serves the maintenance page instead. The process staying alive to say so is not the boot succeeding; it is the boot being refused in a way that leaves a route to the fix. `refuse-boot` describes that.

Two pieces of __wording__ do become wrong when D11 lands, and they are the thing to correct rather than the value:

- `views/admin-dashboard.ejs:31` tells the operator to set `refuse-boot` "to make this fatal instead". Under D11 it is not fatal, it is blocking.
- `config/app-default-config.json:338` says `refuse-boot` "names the provider and the cause and refuses to start". It still names both, and it does refuse to start serving, but "refuses to start" reads as the process exiting.

__Issues:__ Settled here. The two wording corrections it names __landed 2026-09-01__ with [#1157](https://github.com/jwilleke/ngdpbase/issues/1157): the dashboard now says setting `refuse-boot` stops the instance serving and that it stays running to be repaired, and the config comment says it is blocking, not fatal. `postureDocsConsistency.test.ts` holds both, so the old wording cannot come back unnoticed.

### D15 — The ingredients of the shipped posture

`ngdpbase.security.profile` becomes `ngdpbase.security.posture`, a JSON object holding the ingredients of the active posture.

A pattern match over `config/app-default-config.json` for security-shaped names returns 86 keys, which is the wrong list — most are plumbing, and a few must never be displayed at all. Two exclusion rules cut it down:

- __Never an ingredient: anything declared `secret` in `ngdpbase.config.sensitive-values` (formerly `ngdpbase.config.secret-keys`)__ — `session.secret`, `user.security.passwordsalt`, `user.security.defaultpassword`, `addons.demo.admin-account.password`, `mail.provider.smtp.pass`, `auth.google-oidc.client-secret`. A collapsible section that renders these is a disclosure, not a report. `src/utils/redactSecrets.ts` already exists for exactly this and the view reuses it. `session.secret` is additionally a __boot precondition__ ([#1194](https://github.com/jwilleke/ngdpbase/issues/1194)): `src/bootstrap-env.ts` guarantees `NGDPBASE_SESSION_SECRET` is set — generating and backfilling `<FAST_STORAGE>/.env` when it is not — or refuses to start, so the posture can state that the secret is set without ever rendering it, and the shipped literal is never what signs a cookie.
- __Never an ingredient: plumbing and integration wiring__ — directories, filenames, queue sizes, flush intervals, callback URLs, client IDs, team domains. They change how a subsystem runs, not what the instance guarantees.

What remains, grouped as the admin section would group them:

| Group | Ingredients |
|---|---|
| Egress boundary | `security.egress.allowed-ranges`, `security.egress.denied-ranges` |
| Session and cookie | `session.secure`, `session.http-only`, `session.max-age`, `session.idle-timeout-minutes`, `server.trust-proxy` |
| Identity and registration | `auth.password.enabled`, `auth.factors`, `application.registration`, `application.registration.password`, `auth.magic-link.auto-provision`, `auth.magic-link.ttl-minutes`, `auth.oidc.auto-provision` |
| Login throttling | `auth.throttle.enabled`, `.max-attempts`, `.window-minutes`, `.lock-minutes`, `.max-lock-minutes` |
| Agent tokens | `auth.agent-token.enabled`, `.max-per-user`, `.max-ttl-hours`, `.default-ttl-hours`, `.retention-days` |
| Audit | `audit.enabled`, `audit.provider`, `audit.on-failure`, `audit.events`, `permissions.definitions` (each entry's `audit` field declares an event, #1638), `audit.retentiondays` |
| Access control | `access.policies` (which role holds which permission), `roles.definitions` (each role's `required-aal`). A hand edit that gives a sensitive permission to a weaker role, or lowers a role's required level, shows in the boot-to-boot comparison |
| Content sanitisation | `markup.html-policy`, `filters.security.prevent-xss`, `.prevent-csrf`, `.sanitize-html`, `.strip-dangerous-content`, `.allowed-tags`, `.allowed-attributes`, `style.security.allow-inline-css`, `style.security.allowed-properties` |
| Rate limiting | `mail.rate-limit.enabled`, `.max-submissions`, `.window-minutes` |
| Browser security headers | `security.headers.csp-mode` — `report-only` (default), `enforce` or `off`. The policy (`object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'`, plus `nosniff` and `Referrer-Policy`) is fixed in `src/utils/securityHeaders.ts` and has no enforced `script-src` yet. `security.headers.script-src-mode` — `report-only` (default) or `off` — sends a second, report-only policy with a nonce-based `script-src` that reports to `POST /csp-report` (a log line per report, at most 60 a minute, no query string) and blocks nothing; `csp-mode` `off` silences it too ([#1705](https://github.com/jwilleke/ngdpbase/issues/1705), first step). The base policy is [#1488](https://github.com/jwilleke/ngdpbase/issues/1488); the enforced nonce-based script policy is [#1489](https://github.com/jwilleke/ngdpbase/issues/1489). Every inline script in the views already carries a per-response nonce (`res.locals.cspNonce`, [#1703](https://github.com/jwilleke/ngdpbase/issues/1703)); inline scripts written by plugins into cached page HTML cannot, and move to static files first ([#1733](https://github.com/jwilleke/ngdpbase/issues/1733)): `TabsPlugin` is moved (`public/js/tabs-persist.js`, key and uid in `data-` attributes on the wrapper), `FootnotesPlugin` (`public/js/footnotes-crud.js`) and `CommentsPlugin` (`public/js/comments-crud.js`) are moved, with uuid and page name in `data-` attributes on the list host; `CalendarPlugin` is moved (`addons/calendar/public/js/calendar-init.js`, options in `data-` attributes on the container); `DataFeedPlugin` is moved (`addons/feeds/public/js/datafeed-map.js`, centre and zoom in `data-` attributes, points in a `jsonScriptSafe` data block beside the map); `Template:PageTabs` (`WikiRoutes.buildPageTabsHtml`) loads the same `tabs-persist.js`, with the uid and key in `data-` attributes on its wrapper. No server code writes an inline script now, and `src/__tests__/inlineScriptWriters.test.ts` fails on any new one |

`server.trust-proxy` is in the session group deliberately: `resolveSessionSecurity()` reads the two together, and `app.ts:398` already warns when `session.secure` is on while `trust-proxy` is explicitly false. An ingredient list that showed one without the other would hide half of a known interaction. The full interaction — including why `trust-proxy` should be __unset__ on an instance that terminates its own TLS, and why the warning is suppressed there — is in [platform/ngdpbase-and-TLS.md](../platform/ngdpbase-and-TLS.md).

Two things this survey turned up that the view will make visible, and both are the point of having it:

- __`ngdpbase.filters.security.enabled` shipped `false`__, while every sub-flag beneath it — `prevent-xss`, `sanitize-html`, `strip-dangerous-content` — shipped `true`: a row of controls switched on underneath a master switch that was off. Resolved by [#1623](https://github.com/jwilleke/ngdpbase/issues/1623): the switch is gone, and page HTML is always held to the [HTML policy](../html-policy.md); the remaining `filters.security.*` keys shape the comment profile only.
- __`auth.factors` offers only single factors__ (password, email link, identity providers), which is where the absence of MFA ([#421](https://github.com/jwilleke/ngdpbase/issues/421), [#448](https://github.com/jwilleke/ngdpbase/issues/448)) becomes a visible fact rather than a gap somebody has to know about.

__Issues:__ Tracked by [#1145](https://github.com/jwilleke/ngdpbase/issues/1145) — __landed 2026-09-01__. Two of the ingredients it surveys have their own issues: MFA's absence is [#421](https://github.com/jwilleke/ngdpbase/issues/421) and [#448](https://github.com/jwilleke/ngdpbase/issues/448).

### D16 — The posture object names its ingredients; values stay where they are

`ngdpbase.security.posture` lists __which keys__ are in the active posture. Each ingredient's value continues to live at its own flat key, where the code already reads it.

Nothing about resolution changes. `getProperty('ngdpbase.session.secure')` is untouched, every existing call site keeps working, and no key moves out of the flat catalogue. The object is a curated index; the admin section renders it by reading each named key. This is D3 — the posture is a view — expressed as configuration.

It is also the version that cannot go wrong quietly. Holding the values inside the object would make it a second place a setting can be defined, and the failure mode of two sources of truth for a security setting is the whole reason [#1147](https://github.com/jwilleke/ngdpbase/issues/1147) exists.

__Shape: a map keyed by the ingredient, not a list.__ The obvious encoding — groups holding arrays of key names — breaks D4. `mergeArrays()` replaces a plain string array wholesale, so an operator adding one ingredient to a group would have to restate every other member of it or silently drop them. A map merges per entry:

```json
"ngdpbase.security.posture": {
  "ngdpbase.session.secure":       { "group": "Session and cookie" },
  "ngdpbase.server.trust-proxy":   { "group": "Session and cookie" },
  "ngdpbase.audit.on-failure":     { "group": "Audit" }
}
```

Adding an ingredient is one new entry in `app-custom-config.json`. Removing one is an entry set to `null`, which `deepMergeConfigs()` already honours as an explicit override (`ConfigurationManager.ts:552`) and which the posture reads as "not in this view".

__Removal is safe here in a way it would not have been under a preset.__ Removing an ingredient changes no value and no behaviour — the key keeps whatever it is set to, and the code keeps reading it. It only stops being displayed. That is why D4 can offer removal at all.

The group label travels with the ingredient rather than being hardcoded in the template, so the admin section's sections come from configuration and a new ingredient can arrive without a view change.

__Issues:__ Tracked by [#1145](https://github.com/jwilleke/ngdpbase/issues/1145) — __landed 2026-09-01__.

### D17 — The recommendations ship as required pages, carrying an accountability disclaimer

The `baseline`, `hardened` and `regulated` value sets are published as __required pages__ — content rendered inside the running instance — not as a file in `docs/`.

That puts them where they are used. An operator deciding what their deployment needs is reading their own instance, one click from the admin section that edits the posture (D5); a markdown file in the repository is somewhere they may never look. It also means the recommendations travel with the product rather than with the source.

__Every page carries a prominent disclaimer that the operator alone is accountable and responsible for their configuration decisions.__ This is not boilerplate — it is D2 made visible in the product. The whole reason presets were rejected is that software asserting a security posture on an operator's behalf misplaces the accountability, and a page headed "hardened" would quietly reintroduce exactly that if it read as an instruction rather than as advice. The recommendations describe what a deployment shape typically needs; the operator decides what theirs needs, and owns the outcome.

These are pages rendered by ngdpbase, so the content rules in `CLAUDE.md` apply without exception:

- The word "wiki" appears nowhere; the application is named with `[{$applicationname}]`.
- Links between the pages use the page-linking syntax (`[Page Title]`), never a constructed `/view/` URL.
- Anything the configuration system can supply is pulled in rather than hardcoded.
- Each file follows the existing shape: a UUID filename, and frontmatter carrying `title`, `uuid`, `system-category`, `user-keywords`, `slug`, `lastModified` and `author`.

An operator comparing the three needs them side by side, so the natural form is one page presenting all three with a table of the differences, rather than three pages an operator has to hold in their head at once.

__Issues:__ Tracked by [#1146](https://github.com/jwilleke/ngdpbase/issues/1146) — __landed 2026-09-01__ as the Security Posture Recommendations required page.

### D18 — The Security Posture section requires `admin-system`, to view as well as to edit

Both halves take `admin-system`. Nothing less renders the section.

This departs from the usual admin-screen pattern deliberately. Most screens gate viewing on `hasAdminViewAccess()` — `admin-read` OR `admin-system` (`WikiRoutes.ts:7624`) — and reserve `admin-system` for changes. The posture view is treated instead like the carve-outs at `getActiveSessionDetails()` and the admin user list, which require `user-read` rather than `admin-read` because of what they disclose.

__What it discloses is the reason.__ The section is a map of the instance's defences: egress ranges, throttle thresholds, session flags, whether sanitisation is on, audit retention. A reader who can see `auth.throttle.max-attempts` and `lock-minutes` knows how to pace a password-guessing attempt without tripping the lock, and `markup.html-policy` tells them exactly which HTML an author can put in front of a reader. That is not a read-only view of administration; it is operational intelligence about the instance.

The concrete case this closes: the `demo-admin` role holds `admin-read` and exists so a public demo instance can expose every admin screen to visitors. Under the usual pattern it would publish the instance's security configuration to anonymous users. Under D18 it does not see the section at all.

No new permission is introduced — `admin-system` already exists and already means system administration, so the permission catalogue in `config/app-default-config.json` is untouched.

__A non-administrator asks for a report.__ Anyone with a legitimate need to know what the instance guarantees is served by the effective-posture report ([#1146](https://github.com/jwilleke/ngdpbase/issues/1146)), which is a different artefact with a different audience: it states what the instance demonstrates rather than listing the settings that produce it. Whether that report is exposed to non-administrators, and under what gate, is deliberately left to that issue.

__Issues:__ Tracked by [#1145](https://github.com/jwilleke/ngdpbase/issues/1145) — __landed 2026-09-01__.

### D19 — Changing the posture is an audited event

Every change to `ngdpbase.security.posture` or to any ingredient's value is recorded in the audit log: what changed, from what to what, by whom.

When this was decided it was not covered: `src/utils/auditRegistry.ts` marked `admin-system` as `exempt: 'not-implemented'`, with the note that `page-raw-edit` and `admin.sessions.*` existed while the permission itself was not covered. So __no configuration change was audited at all__ — the posture is simply the first place that gap becomes intolerable, because the whole point of the section is that an operator can alter the instance's defences from a web form.

It needed a new event type in the registry (`config-change`, landed in [#1150](https://github.com/jwilleke/ngdpbase/issues/1150)). The registry was then a contract in code; since [#1200](https://github.com/jwilleke/ngdpbase/issues/1200) it is configuration, and since [#1638](https://github.com/jwilleke/ngdpbase/issues/1638) each event is declared on its permission entry's `audit` field, in the same change as its emitter ([audit-developer-guide.md](audit-developer-guide.md)).

Two properties follow from the rest of this guide:

- __A value change and an ingredient add or remove are different events.__ Removing an ingredient changes no value (D4, D16) and is a change to the view; changing a value alters what the instance does. Recording both as "posture changed" would lose the distinction that matters when reading the log back.
- __Secrets never appear in the record.__ D15 excludes them as ingredients, but an audit entry naming a key and its before and after values would reintroduce the disclosure by another route if that list ever grows. `src/utils/redactSecrets.ts` applies here as it does to the view.

__The posture is recorded at boot, and compared against the previous boot.__ Auditing only the changes made through the UI leaves two holes: an `app-custom-config.json` edited directly on disk emits nothing, and neither does the state an instance started in. Recording the posture at every start closes the second; comparing that record against the one from the previous start closes the first, because a change made on disk, or while the process was stopped, shows up as a difference between two consecutive boots even though nothing observed the edit itself.

This is not the self-scoring D20 rejects. The comparison is against __this instance's own previous state__, which is a fact it holds, rather than against a recommended value set nobody can define.

__The record is hash-chained, and that is where its strength comes from.__ `chainEnabled()` returns true unconditionally in `BaseAuditProvider`, so every storing provider stamps every record — `stampRecord(prepared, chainSeq + 1, chainPrevHash)` at `BaseAuditProvider.ts:297`. A posture event is an ordinary audit event and inherits the sequence and the chain with no integrity mechanism of its own. The boot-to-boot comparison therefore rests on a verified chain rather than on trusting a file: a record altered or removed between two boots breaks verification at that point.

__Truncation is detectable as of [#1138](https://github.com/jwilleke/ngdpbase/issues/1138) — landed 2026-09-01 — but only when a witness is configured.__ The chain itself still detects modification and not removal of the tail; what closes the gap is publishing the head where the audited machine cannot rewrite it. `offBox: boolean` is gone: nothing on the machine can verify that a path leaves it, so `getGuarantees()` reports where and when the head was published and the reader judges (D21). With no destination configured, truncation stays undetectable and the report says so rather than claiming otherwise. An operator with write access to the log directory can delete the last records and recompute from there undetected — which is exactly the sequence that matters here: weaken a posture setting, then trim the log behind it. So the posture record is fully auditable against __alteration__ today, and against __deletion__ only once the head is anchored off-box. That makes #1138 a dependency of this design's strongest claim rather than general audit hardening.

__The `CHAIN_RESTART_EVENT` interaction was checked when [#1156](https://github.com/jwilleke/ngdpbase/issues/1156) landed, and there is no collision.__ The previous posture record is found by event type over the loaded records, independent of chain segment, so a restart between two boots does not hide it. The ordering concern does not arise either: `restartAuditChain` is never called automatically — deliberately, because a system that silently repairs its own audit chain is worse than one that stays visibly broken — so it cannot land at the same moment as a boot record.

__One limit worth knowing__, found while implementing this: only the last 1000 lines of the log are loaded for search (`FileAuditProvider.ts:610`). On a busy instance the previous boot's record can fall outside that window, so the comparison reports __unknown__ rather than "no change". Reporting the second from the first would be a false all-clear at exactly the moment an operator is relying on the check.

__The previous posture is read back from the audit log, not from a side file.__ Every storing provider reports `queryable: true` and is tamper-evident when the chain is on (`BaseAuditProvider.ts:219`), so the comparison inherits the integrity the log already has and there is one place the history lives. `NullAuditProvider` guarantees nothing and is not queryable — so an instance deliberately running without auditing has nothing to compare and records nothing, which is the correct outcome rather than a gap: that operator chose no audit trail, and the choice is itself on the record.

The wider gap — that no administrative configuration change was audited — was larger than this epic and got its own issue, [#1150](https://github.com/jwilleke/ngdpbase/issues/1150) (landed: `config-change`).

__Issues:__ __Landed 2026-09-01__ across [#1148](https://github.com/jwilleke/ngdpbase/issues/1148) (durability reported, not asserted), [#1149](https://github.com/jwilleke/ngdpbase/issues/1149) (lifecycle events), [#1150](https://github.com/jwilleke/ngdpbase/issues/1150) (configuration changes audited), [#1156](https://github.com/jwilleke/ngdpbase/issues/1156) (the boot record and previous-boot comparison) and [#1138](https://github.com/jwilleke/ngdpbase/issues/1138) (the off-box witness its strongest claim depended on).

### D20 — The instance never scores itself against a recommended posture

Nothing compares an instance's settings to `baseline`, `hardened` or `regulated` and reports how far off it is. No drift warning, no compliance percentage, no red badge for a setting that differs from a recommendation.

The reason is that the thing it would compare against does not exist. There is no authoritative value set for a regulated deployment; consultants in this space err toward caution, and no two auditors agree on the same instance. A number this project invented, rendered as a deviation, would be the software asserting a judgment it cannot support — D2's objection to preset labels, one level further down.

The recommendation pages (D17) remain, and are the right form for this: advice an operator reads and applies, carrying the disclaimer that the decision and its consequences are theirs.

__What replaces it is stronger, not weaker.__ The instance states what it is set to (D5), and every change to that is audited (D19). An assessor gets the current configuration and its full history of changes — facts, with no interpretation layered on top — rather than a score against a benchmark whose provenance nobody can defend.

An optional comparison could be added later as a __log-only__ check, with no bearing on the UI and no editing behaviour attached to it. It is not part of this work.

__Issues:__ A rejection rather than a unit of work. No issue.

### What `ngdpbase.security.profile` did before it was removed

Historical: [#1144](https://github.com/jwilleke/ngdpbase/issues/1144) removed the key (landed 2026-09-01, [D7](#d7--ngdpbasesecurityprofile-is-removed)), and it has no consumers left. This is what the code did before that, recorded because the decision above depended on it. The key ships as `"baseline"` (`app-default-config.json:334`) and has two documented values, `baseline` and `hardened`. It gates no mechanism. It has two live consumers:

1. __It defaults `ngdpbase.audit.on-failure`__ — `AuditManager.ts:364-370`. The explicit key wins; the profile supplies `refuse-boot` on `hardened` and `continue` otherwise.
2. __It decides whether a contradictory egress configuration is fatal__ — `egressPolicy.ts:49` reads it, `app.ts:299-310` acts on it. When the allowed and denied CIDR lists contradict each other, the conflicts are logged either way; on any profile other than `baseline` the instance then refuses to boot, and on `baseline` it drops the offending entries and continues. This consumer arrived with [#1133](https://github.com/jwilleke/ngdpbase/issues/1133), not [#1118](https://github.com/jwilleke/ngdpbase/issues/1118), and it tests `!== 'baseline'` rather than `=== 'hardened'`.

__The first consumer is inert in a stock install.__ `app-default-config.json:339` ships `"ngdpbase.audit.on-failure": "continue"`, so the `configured ||` branch always takes the shipped value and the profile's default is never reached. It applies only if an operator explicitly empties the key. The divergence warning at `AuditManager.ts:375` is therefore the half that actually runs: a `hardened` instance that never touched `on-failure` warns at every boot, and the preset it is warning about never applied. That is worth knowing before deciding what to remove — the auditing preset has almost nothing to regress, while the egress consumer has real behaviour.

### D21 — The report is not called `guarantees`

The [#1146](https://github.com/jwilleke/ngdpbase/issues/1146) report states __facts about what the running system does__. It is not called `guarantees`, and neither is any field generalised from `AuditManager.getAuditPosture()`.

The word was rejected on evidence rather than taste: one of the four existing booleans cannot support it. `BaseAuditProvider.getGuarantees()` returns `durable: this.chainEnabled()`, and `chainEnabled()` is `return true` unconditionally — so every storing provider claims durability. `FileAuditProvider` queues records in memory, flushes on a 30-second timer or at 1000 records, and appends without `fsync`. An unclean exit loses everything in that window, silently: the chain resumes from the last written record at boot, verification passes, and nothing shows anything is absent. Filed as [#1148](https://github.com/jwilleke/ngdpbase/issues/1148).

__And no single-node instance can honestly promise durability anyway.__ It means write, `fsync`, then acknowledge — and even that trusts a controller cache, while a failed disk takes the log with it. Generalising `guarantees` across every subsystem would have propagated a word the strongest subsystem cannot live up to.

So the report states what is measurable — the flush interval, whether refuse-on-failure events are written synchronously, which provider is active and whether it is degraded — and the reader draws the conclusion. That is D20's principle applied to the report: state facts, do not score.

__As of [#1158](https://github.com/jwilleke/ngdpbase/issues/1158) refuse-on-failure events ARE written synchronously__, so that fact now reads the other way. `getDurability()` reports `fsync: false` — `standard` and `volume` events are still buffered — alongside `fsyncedClasses`, which names the event types that are written through and `fsync`ed before the action completes. Naming them rather than flipping the boolean is the same discipline: `fsync: true` would promise durability for the buffered tiers that do not have it, and a bare `false` would hide a guarantee the critical path genuinely provides. A partial guarantee has to be stateable, or it rounds to a claim that is wrong in one direction or the other.

The concrete name is left to #1146, where the report is built. The constraint recorded here is what it may not be, and why.

__Issues:__ Settled by [#1148](https://github.com/jwilleke/ngdpbase/issues/1148), which supplied the evidence, and [#1158](https://github.com/jwilleke/ngdpbase/issues/1158) — __landed 2026-09-02__ — which made the critical tier durable so the report has a stronger fact to state. The report's actual name is [#1146](https://github.com/jwilleke/ngdpbase/issues/1146)'s.

### D22 — Audit storage hardening is operator advice, not new configuration

Pointing the audit log at its own volume needs no new key. `ngdpbase.audit.provider.file.logdirectory` already exists (`app-default-config.json:341`, read at `FileAuditProvider.ts:104`) and is separate from `ngdpbase.logging.dir`, so the two can already diverge although both default to `${FAST_STORAGE}/logs`.

It belongs in the recommendation pages (D17) because of what it does and does not buy:

- __It isolates failure.__ A full or failed content volume does not stop auditing.
- __It enables separation of duties.__ A separate path can carry different ownership and mount options — on Linux, an append-only attribute lets the process add records while preventing it from truncating or rewriting them, which is the only meaningful local mitigation of the truncation gap in [#1138](https://github.com/jwilleke/ngdpbase/issues/1138).
- __It does not make the log durable.__ The gap is the in-memory queue, not the file's location; a different disk takes the same buffered writes at the same moment and loses the same events.
- __It does not survive the machine.__ A separate local disk is the same host, and anyone who can delete records on one path can delete them on the other.

This is exactly the shape of advice D17's pages exist for: an operator hardening choice with a stated benefit and a stated limit, owned by the operator rather than asserted by the software. D23 records the same shape for the witness destination itself.

__Issues:__ Carried by [#1146](https://github.com/jwilleke/ngdpbase/issues/1146)'s recommendation page — __landed 2026-09-01__. The truncation limit it names is [#1138](https://github.com/jwilleke/ngdpbase/issues/1138).

### D23 — Configuring the witness: what it is, and what it is not

[#1138](https://github.com/jwilleke/ngdpbase/issues/1138) built the mechanism; this records how it is set up and, more importantly, the ways it can look like it is working when it is not. Written after configuring it on a live instance, where three of them turned up in the first ten minutes.

__The setting.__ `ngdpbase.audit.chain-witness.destination` is a __file path__, not a directory. The provider appends one JSON line per publication and never rewrites the file:

```json
{"seq":1977,"hash":"7225256d52…","instance":"jimstest","publishedAt":"2026-09-02T08:27:08.940Z"}
```

A sequence number and a hash — a fingerprint, not content. Publishing more would put audit *data* wherever the witness lives, which is a far larger trust decision than publishing a fingerprint of it. Appending rather than overwriting is deliberate: a witness store that can be rewritten reproduces the original problem one hop away, and the history of heads is itself the evidence.

__`interval-minutes` is the security parameter, not a performance knob.__ The gap between publications is exactly the window an attacker can truncate within: publish hourly and the last hour of records can be removed with nothing to notice. It defaults to 60. A zero or negative value publishes on every flush rather than never, so a misconfiguration fails toward more evidence.

__A configuration-file edit needs a restart.__ `ConfigurationManager` loads `app-custom-config.json` at boot and has no file watcher, so editing the file on disk changes nothing until the instance restarts. Setting it through the admin UI instead calls `setProperty`, which updates the running configuration and the file together.

#### The five ways it can be wrong while looking right

__1. The destination is on the same machine as the log.__ This is the one that matters most and the easiest to get wrong, because `${FAST_STORAGE}` is right there in every other path in the file. A witness on the same volume as `audit.log` is deletable by anyone who can delete the log, so it converts the verifier's honest `unknown` into a confident `intact` backed by nothing — __strictly worse than no witness at all__. The destination must be on different hardware.

__2. The mount is absent and the path quietly becomes local.__ If the destination is a network mount, ask what happens when it is not mounted. On macOS this fails safe: `/Volumes` is root-owned, so `ensureDir` gets `EACCES`, the provider logs that truncation is undetectable while no witness is being written, and carries on. That is the correct behaviour and it should be verified rather than assumed on any given host — a platform where the mount point *is* writable would silently create a local directory and start writing an on-box "off-box" witness, which is failure mode 1 arriving by accident.

__3. The instance name is wrong, so one store cannot hold several instances.__ Found on a live instance immediately after configuring it: every witness line said `"instance":"ngdpbase"` on an instance named `jimstest`. The publisher read `ngdpbase.applicationname`, which is spelled `ngdpbase.application-name` everywhere else in the codebase, so the lookup always missed and always took the fallback. Fixed and regression-tested. The general lesson is the one this document keeps arriving at: a field that is never read back is a field nothing checks, and the first read is where it fails.

__4. The credentials to reach the witness are on the audited box.__ A read-write network share reached with credentials stored on the machine is deletable by whoever owns the machine. This defeats a careless truncation — someone who trims the log and does not think about the remote copy — and not a thorough one. It is a real improvement over `unknown` and it is not the strong form.

The strong form is a destination the instance can __add to but not remove from__: an append-only share, a write-once store, or a filesystem with snapshots the instance cannot delete. That is an operator hardening decision, so per D17 it belongs in the recommendation pages rather than in a key this project defines.

__5. The verifier resolves the witness path from the configuration it can see.__ Not a fifth way to be wrong so much as a way to think you are. Running `scripts/verify-audit-chain.ts` from a source checkout reads *that* checkout's configuration, where the destination is empty — so it reports `VERIFIED, BUT UNWITNESSED` for a log whose instance is publishing perfectly well. Pass the witness explicitly when verifying an instance from outside it:

```bash
npx tsx scripts/verify-audit-chain.ts /path/to/audit.log --witness /path/to/audit-witness.jsonl
```

which answers with the statement the whole mechanism exists to make: *the log is consistent with the published head, truncation would have been detected.* An assessor holding their own copy of a head uses `--head <hash>` instead, which is the strongest form because the value never passed through the audited machine's configuration at all.

__What the software says about all of this: nothing.__ Consistent with D13 and D21, the code takes no view on whether a destination is genuinely off-box and never claims that it is — nothing running on the machine can verify that a path leaves it, and asserting so would repeat the `durable: true` defect [#1148](https://github.com/jwilleke/ngdpbase/issues/1148) removed. It reports where it published and when. The operator states what that destination actually is, and owns the claim.

__Issues:__ Mechanism by [#1138](https://github.com/jwilleke/ngdpbase/issues/1138) — __landed 2026-09-01__; the verifier that reads it is [#1161](https://github.com/jwilleke/ngdpbase/issues/1161). The instance-name defect in failure mode 3 was fixed on 2026-09-02.

### D24 — Boot paths: which act, which only wire, and how an acting one is attributed

Boot-time code runs with no request and therefore no actor ([#1197](https://github.com/jwilleke/ngdpbase/issues/1197), split from [#631](https://github.com/jwilleke/ngdpbase/issues/631)). Every `initialize()` / `register()` in `src/` and `addons/` — 93 by count, 2026-09-05 — was walked and classified. A path __wires__ when it registers handlers, reads configuration, builds objects or creates its own storage directory. A path __acts__ when a page, an account, a record or the instance's own configuration exists or is gone afterwards. Only acting paths receive a context; a parameter nothing reads is the ceremony this decision refuses.

__The constraint that shaped the mechanism.__ `AuditManager` is the last manager to initialise, so the bootstrap admin and the start-up retention purge run before any audit sink exists. `src/context/bootActions.ts` gives an acting path `systemContext(engine, reason)` — the principal named in `.env` (#631), origin `boot`, a stated reason — and `recordSystemAction()`, which records now when the sink is up and otherwise holds the record in the boot ledger, flushed once by `AuditManager.initialize` after `system-start`. Either way the record names who, from where and why.

| Boot path | Classification | What it does, and the record |
| --- | --- | --- |
| `PageManager.seedRequiredPages` (from `WikiEngine` at the end of start-up, [#1405](https://github.com/jwilleke/ngdpbase/issues/1405)) | __acts__ | seeds required pages this site has never had through `savePage` — recorded by `savePage` as `page-create` with `editor` = the principal |
| `AddonsManager.seedAddonPages` (from `app.ts` after the engine) | __acts__ | seeds and reseeds addon pages through `savePage` — recorded by `savePage` as `page-create` / `page-edit` with `editor` = the principal |
| `UserManager.createDefaultAdmin` | __acts__ | creates the bootstrap account — `user-create`, principal, `boot`, via the ledger |
| `VersioningFileProvider.runRetentionPurge(systemContext(…))` | __acts__ | destroys pages past the delete-retention window — `page-delete` action `purge` per page, principal, origin `boot`; the hourly tick passes `scheduleContext(…)` and records the same with origin `schedule` ([#1196](https://github.com/jwilleke/ngdpbase/issues/1196): the purge takes the `JobContext` itself, not a string saying when) |
| `FileAuditProvider.cleanup(systemContext(…))` | __acts__ | removes audit archives past the retention window — `security-event` action `audit-archive-purge` per archive, principal, origin `boot`, written through the provider itself because the manager above it is still initialising; the hourly tick records the same with origin `schedule` (#1196) |
| `bootstrap-env` session-secret backfill (#1194) | __acts__ | writes `NGDPBASE_SESSION_SECRET` into the instance `.env` — `config-change`, principal, `boot`, recorded from `app.ts` once the sink is up; the value itself is never recorded |
| `AuditManager.recordStart` → `system-start`, `posture-recorded` | __acts__ (records) | the lifecycle and posture records themselves — now attributed to the principal with origin `boot` rather than the literal `system` |
| `AgentTokenManager.purgeExpired` | acts on housekeeping, unrecorded by design | drops token records that are already expired or revoked; the revoke or the expiry was the auditable moment and was recorded then |
| `SearchManager` / `MiniSearchProvider` index build, `MediaManager` index load, `CacheManager` warm, `AddonsManager.backfillIndexAddonStamps` | acts on derived state, unrecorded by design | rebuilds what can be rebuilt from the pages and files; nothing an assessor asks "who" about |
| `BackupManager` scheduled backup | __acts__ (on the tick) | the tick calls `createBackup` with an actor built from `scheduleContext(…)` — `backup-create` names the principal, origin `schedule` and the reason instead of `unknown` / `actorMissing` (#1196) |
| `MediaManager` scan timer, `NotificationManager` autosave, `MiniSearchProvider` persist, `LinkParserHandler` refresh, `FileAuditProvider` flush, `AgentTokenManager` maintenance, journal reminders, feeds ingest | wires a timer; the tick acts on derived state, unrecorded by design (#1196) | each tick rewrites what can be rebuilt (indexes, caches, the notification and feed-record stores) or emits nothing an assessor asks "who" about; a `JobContext` nothing reads was not added — the parameter arrives when the tick first records something |
| every other `initialize()` / `register()` — managers, providers, parsers, plugins, the six addon `register()`s | __wires__ | registers, reads, builds; `mkdir` of its own storage directory counts as wiring |

Two paths were re-read on the way and found to be wiring after all: `FileAuditProvider.initialize` (opens the log, writes nothing until an event arrives) and `BasicAttachmentProvider.initialize` (creates an empty metadata file when none exists — storage, not content).

### D25 — Files that hold secrets are owner-only

Decided with Jim, 2026-10-02 ([#1560](https://github.com/jwilleke/ngdpbase/issues/1560)). The files that hold secrets are written `0600` (owner read and write), in `0700` directories:

- the user store (`users.json`, `sessions.json`), which holds password hashes;
- the credentials store (`credentials.json`);
- the instance `.env`, which holds every generated key;
- backups, which contain the user and credentials stores.

Every other file the app writes (pages, indexes, logs) keeps the process's default mode, so a sync or backup tool running as another account still works.

At boot, an existing secret file that is wider than `0600` is tightened and logged. One owned by a different account than the server runs as refuses the boot, naming both UIDs. No UID is configured: the mode is set on write, so the owner is whoever runs the server (a login account, `node` in the image, the pod's user). Backups that go to a filesystem that does not honour modes (an SMB share) log a warning rather than fail.

__Shared group__ ([#2747](https://github.com/jwilleke/ngdpbase/issues/2747), decided with Jim, 2026-12-10). The setting `ngdpbase.security.shared-group`, off by default, is for a host where the server runs as its own service account and operators share its group (`ngdpsvc:ngdp`). Off, everything above holds unchanged. On, the same files are group read-write, `0660` in `2770` directories (setgid, so a new file takes the directory's group), and at boot an existing secret file only loses access for others: its group access is kept, and one owned by another account still refuses the boot. The instance `.env` stays `0640` either way ([#2690](https://github.com/jwilleke/ngdpbase/issues/2690)). Every mode is asked of `src/utils/secretFileMode.ts`; a test fails on a literal mode anywhere else in `src/` or `scripts/`. The setting is read when the configuration loads, so a file written before that, at bootstrap, is still owner-only, and a file already on disk changes mode when it is next written.

__With the setting on, any member of the group can replace sign-in data.__ The user and credentials stores (password hashes, passkeys, TOTP seeds, sessions) become writable by the group, so a group member can sign in as anyone, an administrator included. Turn it on only where every member of the group is trusted as an administrator.

__What this does not protect against:__ permissions keep out other local accounts and processes, not root. Anyone with root on the host, with the disk, or with a copy of a backup is outside what they protect. Backups are not encrypted today; encrypting them is an optional setting still to be built ([#1561](https://github.com/jwilleke/ngdpbase/issues/1561)). The instance `.env` should be kept somewhere other than the server.

## Deferred to implementation

Not decisions — settled things that must not be lost when this guide is read for its decisions.

- __Three audit issues are filed and linked to the epic__ and D19 depends on them: [#1148](https://github.com/jwilleke/ngdpbase/issues/1148) (`durable` asserted but not delivered), [#1149](https://github.com/jwilleke/ngdpbase/issues/1149) (`system-start` / `system-shutdown`, so an unclean exit is detectable) and [#1150](https://github.com/jwilleke/ngdpbase/issues/1150) (no administrative configuration change is audited anywhere).
- __Check the `CHAIN_RESTART_EVENT` interaction__ ([#1124](https://github.com/jwilleke/ngdpbase/issues/1124)) when implementing D19. A boot-time posture record and a declared chain discontinuity can land at the same moment, and their order matters.
- ~~__Correct two pieces of wording when D11 lands.__ `views/admin-dashboard.ejs:31` says setting `refuse-boot` makes the failure "fatal instead"; `config/app-default-config.json:338` says it "refuses to start". Both describe a process that exits.~~ __Done__ — both corrected by [#1157](https://github.com/jwilleke/ngdpbase/issues/1157) and guarded by `postureDocsConsistency.test.ts`.
- ~~__Rewrite [#1144](https://github.com/jwilleke/ngdpbase/issues/1144) and `docs/planning/security-profile.md`__, which both still describe the preset model D2 replaced.~~ __Done.__ [#1144](https://github.com/jwilleke/ngdpbase/issues/1144) was rewritten on 2026-09-01 and `security-profile.md` carries a superseded banner. The sweep was completed on 2026-09-02: `docs/managers/ConfigurationManager.md`, `docs/planning/Security-auditing.md` and three code comments also described the recommendations as configuration, and were corrected.
- __Gating of the [#1146](https://github.com/jwilleke/ngdpbase/issues/1146) report__ is deliberately that issue's decision, not this guide's (D18).

## Open decisions

These are being worked one at a time; each is recorded above as it is settled.

*None.* Every decision above names the issue that carries it. [#1137](https://github.com/jwilleke/ngdpbase/issues/1137) closed on 2026-09-02 with all twelve of its sub-issues completed and all twelve of its acceptance criteria met; further posture work is filed fresh against this document.

## See also

- [Security posture: principles and decisions](#security-posture-principles-and-decisions) — P1, P2, numbered decisions D1–D25
- [authentication-developer-guide.md](authentication-developer-guide.md) — sign-in, levels, step-up
- [audit-developer-guide.md](audit-developer-guide.md)
- [configuration-developer-guide.md](configuration-developer-guide.md)
- `src/context/ActorContext.ts`, `src/utils/subjectMayDo.ts`

## Known gaps

- [#3116](https://github.com/jwilleke/ngdpbase/issues/3116) — a plain `PermissionSubject` literal handed straight to a core manager (`savePage` and the rest) is refused at the managers' entry since [#3116](https://github.com/jwilleke/ngdpbase/issues/3116); [#2738](https://github.com/jwilleke/ngdpbase/issues/2738) closed `host.ApiContext.from` and the hand-written `JobContext`.
- [#1925](https://github.com/jwilleke/ngdpbase/issues/1925) — a user cannot make a new set of recovery words while signed in yet. When it is built, its screen asks the recovery-words consent for the new set (the hook is `WikiRoutes.recordRecoveryWordsSaved`, `how: new-words`); until then a user who lost their words can only keep the reminder.
- [#1775](https://github.com/jwilleke/ngdpbase/issues/1775) — shared folders: slices 1 and 2 and `/shared/executive` are built ([#2124](https://github.com/jwilleke/ngdpbase/issues/2124), [#2125](https://github.com/jwilleke/ngdpbase/issues/2125), [#2095](https://github.com/jwilleke/ngdpbase/issues/2095)). A folder other than `default` and `executive` opens to anyone but administrators (read and file) and executives (read), only through a policy written in configuration until the admin Shared folders screen ([#2126](https://github.com/jwilleke/ngdpbase/issues/2126)); rotation, recovery with the words, add-on folders and deleting a folder come later (a new set of words is built, [#2144](https://github.com/jwilleke/ngdpbase/issues/2144)) ([SharedFolderManager](../managers/SharedFolderManager.md#known-gaps)).
- [#1999](https://github.com/jwilleke/ngdpbase/issues/1999) — a job id's `<slug>.` prefix is enforced in an add-on's policies and by `host.registerJob` / `host.registerMaintenance`, which also refuse an id already registered ([#2737](https://github.com/jwilleke/ngdpbase/issues/2737)), but not at `BackgroundJobManager.registerJob`, which cannot tell its caller and still replaces an id with a warning (`BackupManager` re-registers `backup.auto` that way when its settings change).
- [#2179](https://github.com/jwilleke/ngdpbase/issues/2179) — an add-on refused partway through its `register()` (a receiver that declares `writesEncrypted`, or any other refusal) keeps what it registered before the refusal: its shims, receivers and routes stay live while it is marked failed, as core cannot unload a half-loaded add-on. The slug `core` is not reserved either: an add-on can register ids under `core.`, though not with `writesEncrypted`.
- [#1762](https://github.com/jwilleke/ngdpbase/issues/1762) — proxy access is complete (slices 1–7), reachable while `ngdpbase.auth.proxy-access.enabled` is on. The private-store risk (a proxy's username matching the owner's) is closed, and the audit queries take the subject. Left: the "Jim acted for you" entries wait for the sign-in history page ([#1766](https://github.com/jwilleke/ngdpbase/issues/1766)); after a proxy approves a device, the browser's provider session stays signed in as the user represented, so the proxy's own app sign-in is refused (fails closed) until that session ends.
- [#2093](https://github.com/jwilleke/ngdpbase/issues/2093) — the `executive` role reads through the ordinary page decision, so a one-off page whose `audience` leaves `executive` out stays closed to it until whoever owns the page adds the role. The add-ons' own screens carry no audience (above), so they open to it through the add-ons' grants ([#2094](https://github.com/jwilleke/ngdpbase/issues/2094)); a site that seeded those pages before then keeps their old lists until the add-on's upgrade clears them.
- [#1937](https://github.com/jwilleke/ngdpbase/issues/1937) — what a closed account's sessions still cannot be checked against (old sessions with no sign-in time, stores that cannot list by id) is in the authentication guide's Known gaps.
- [#1962](https://github.com/jwilleke/ngdpbase/issues/1962) — page surfaces not yet through the page-list door: the keyword and category catalogs on the `/search` page and in the editor (`SearchManager.getAllUserKeywords` / `getAllSystemKeywords` / `getAllCategories`) name keywords of pages the reader cannot open; the journal marquee's public-entry count (`JournalDataManager.publicCount`) counts them; a keyword share album's pages are chosen by `searchByUserKeywords` and its own exclusion list (`ShareManager.isPageExcluded`: private, audience), a second copy of part of the rule that does not see a policy such as a system-category deny. `SearchManager.getSuggestions` and `WikiRoutes.searchSuggestions` filter nothing but are not routed.
- [#1964](https://github.com/jwilleke/ngdpbase/issues/1964) — the provider-level listings that decide Tier 1 from a principal list, not through the page-list door (`getRecentChanges` for RecentChanges and AppHealth, `getPagesSharedWith` for "shared with me"), are given no enabled add-ons and no administrator exception, so an `addon:<slug>` page is left out of them even for a user with the add-on on, and an audience page is left out for an administrator outside its audience. It under-lists; it never shows the page to anyone else.
