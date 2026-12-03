# Architecture

A one-page map of ngdpbase: the parts, how they connect, what runs where, what changed lately and where each decision is recorded. It is a map, not the detail. Each section links to the document that has the detail. When a change adds, removes or moves a component, or changes where a site runs, update this page in the same pull request.

Last refreshed 2026-12-03, against ngdpbase 5.49.0 (master at [`6e2ac48`](https://github.com/jwilleke/ngdpbase/tree/6e2ac4849277b3f54dd4a0384a7d71ecdc41e728)). Related: [CODE_STANDARDS.md](./CODE_STANDARDS.md), [SECURITY.md](./SECURITY.md), [CONTRIBUTING.md](./CONTRIBUTING.md), [AGENTS.md](./AGENTS.md), [developer guides](./docs/guides/README.md).

## The parts

ngdpbase is a wiki on Node.js, TypeScript and Express 5. Everything it does is done by a manager: a class that extends `BaseManager`, owns one concern, and is found through `engine.getManager('Name')`. The engine, [`WikiEngine`](https://github.com/jwilleke/ngdpbase/blob/6e2ac4849277b3f54dd4a0384a7d71ecdc41e728/src/WikiEngine.ts), creates the managers in a fixed order at start-up and stops them in reverse. It registers up to 47 (two, EmailManager and MediaManager, only when configured). Routes, plugins and add-ons call managers; they never reach around them to storage.

Request path. [`src/app.ts`](https://github.com/jwilleke/ngdpbase/blob/6e2ac4849277b3f54dd4a0384a7d71ecdc41e728/src/app.ts) sets up Express, sessions, a per-response script nonce and three gates: signed-out writes are refused unless on a named list, a CSRF check, and a consent gate for terms the person has not accepted. Routes then mount: the install wizard, the OpenID Connect provider (when on), add-on routes, and `WikiRoutes`, which serves every page. Each request gets a `WikiContext` carrying the user, the page and the engine, and it is passed to managers and plugins so they all see the same person.

Managers, grouped by job:

- Pages and content: `PageManager` (the one door for every page read and write), `TemplateManager`, `ValidationManager`, `SchemaManager`, `AttachmentManager`, `MediaManager`, `AssetManager`, `FileManager`, `CommentManager`, `FootnoteManager`, `VariableManager`.
- Rendering: `MarkupParser` (JSPWiki syntax plus Markdown through a WikiDocument DOM), `FilterManager`, `PluginManager` (the `[{Plugin}]` calls), `RenderingManager`, `CacheManager` (one page cache, invalidated by data versions), `SearchManager` (a provider named Lunr, with a MiniSearch index).
- People and sign-in: `UserManager`, `IdentityManager` (people, contacts and organizations as identity records), `OrganizationManager`, `RoleManager`, `AuthManager`, `AgentTokenManager`, `OidcManager`.
- Access: `PolicyDecisionPoint`, `PolicyInformationPoint`, `PolicyEvaluator` and `PolicyValidator` decide who may do what. `AuditManager` records it.
- Sharing and review: `ShareManager` (read-only links), `SharedFolderManager`, `ConsentManager`, `ReviewManager`.
- Data in and out: `ImportManager` and `ExportManager` (the ICE engine in `src/ice`), `BackupManager`, `DatabaseManager`.
- Running the site: `ConfigurationManager`, `CatalogManager`, `MetricsManager`, `SessionStatsManager`, `NotificationManager`, `EmailManager`, `BackgroundJobManager` (scheduled jobs), `UpgradeCheckManager` (run-once checks after an update), `AddonsManager`.

```mermaid
flowchart TB
  browser["Browser, API client, device"] --> app["Express app (src/app.ts)<br/>sessions, CSRF, signed-out write gate, consent gate"]
  app --> routes["Routes: WikiRoutes, OIDC provider (/oidc), install wizard, add-on routes"]
  routes --> engine["WikiEngine<br/>creates and stops the managers"]
  addons["Add-ons: calendar, forms, journal, feeds, elasticsearch, demo,<br/>plus add-ons installed from npm"] -->|"register routes, plugins, jobs"| engine

  subgraph content ["Pages and rendering"]
    page["PageManager"]
    markup["MarkupParser, PluginManager, RenderingManager"]
    cache["CacheManager"]
    search["SearchManager"]
  end

  subgraph people ["People and access"]
    auth["AuthManager"]
    ident["UserManager, IdentityManager, RoleManager"]
    pdp["PolicyDecisionPoint"]
    audit["AuditManager"]
  end

  subgraph storage ["Storage"]
    files["Files under the data folder:<br/>pages, versions, attachments, sessions, config"]
    vaults["Private stores and vaults (encrypted)"]
    sqlite["SQLite with SQLCipher<br/>(DatabaseManager, add-on data)"]
    creds["Credentials store<br/>(passkeys, TOTP seeds)"]
  end

  engine --> content
  engine --> people
  page --> files
  page --> vaults
  page --> pdp
  page --> markup
  markup --> cache
  page --> search
  auth --> creds
  auth --> ident
  ident --> files
  pdp --> ident
  pdp --> audit
  engine --> sqlite
  backup["BackupManager"] -.->|"archives, encrypted"| files
  backup -.-> sqlite
  backup -.-> creds

  auth --- password["Password"]
  auth --- passkey["Passkey (WebAuthn)"]
  auth --- totp["TOTP second factor"]
  auth --- magic["Email magic link"]
  auth --- oidcin["Outside OIDC providers"]
  auth --- tokens["Agent tokens, Cloudflare Access, authentik bearer"]
```

## Storage

Pages are Markdown with YAML front matter in files, with versions kept as compressed deltas. There is no required database. The data folder (`FAST_STORAGE` for small hot files such as sessions and config, `SLOW_STORAGE` for pages and attachments) holds the instance. A private page lives in a store; an encrypted store (a vault) is sealed and kept out of every shared index. `DatabaseManager` is the one door to an optional SQLite database, encrypted with SQLCipher when a key is set; add-ons declare the databases they use, and the default provider is `none`. Credentials (passkeys, TOTP seeds, signed rows) are in a separate store owned by `AuthManager`. Detail: [storage guide](./docs/guides/storage-developer-guide.md), [backup guide](./docs/guides/backup-restore-guide.md), [project structure](./docs/architecture/PROJECT-STRUCTURE.md).

## Sign-in

`AuthManager` is the only door; routes never call a provider. Built in: password, email magic link, passkey (WebAuthn, registered only when `ngdpbase.application.base-url` is set to an https or localhost address), TOTP as a second factor, any number of outside OpenID Connect providers (`ngdpbase.auth.oidc.providers`), Cloudflare Access, an authentik bearer token, and agent tokens. Separately, `OidcManager` can make the site itself an OpenID Connect provider at `<base-url>/oidc` (off unless `oidc-auth-server.enabled`). Roles can require a stronger sign-in level, and sensitive actions ask for a fresh sign-in (step-up). Add-ons may register more providers but not under a core id. Detail: [authentication guide](./docs/guides/authentication-developer-guide.md), [OidcManager](./docs/managers/OidcManager.md), [access control](./docs/architecture/Access-Control.md).

## Add-ons

`AddonsManager` loads an add-on after the session middleware and before `WikiRoutes`, through a host object (routes, plugins, jobs, databases, forms). Six ship in [`addons/`](./addons/README.md): calendar, demo, elasticsearch, feeds, forms, journal; each is off until `ngdpbase.addons.<slug>.enabled`. A site can also name npm add-ons in its config; core installs them into the data folder, pinned and checked against their provenance. Detail: [addon architecture](./docs/platform/addon-architecture.md).

## What runs where

A snapshot, not live state. As of 2026-12-03, from the Dreamwright board and the operating guide for the Mac `jimstest` (a private repo). Nothing here was read from the Mac by whoever wrote this page; read the live state with `ngdp list` (the shell function in `scripts/svc-account/OPERATING.md` of `cwillecke/assistant-instructions-clara`, which runs `pm2` against the shared daemon) and `ps -o user=,command= -p $(pgrep -f dist/src/app.js | tr '\n' ',' | sed 's/,$//')` for the real owner of each process.

| Site (pm2 name) | Version at last check | OS user | Checkout, under `/Volumes/hd2A/` | Data folder |
| --- | --- | --- | --- | --- |
| Accounting Dev | 5.49.0 | cwillecke (unconfirmed, see below) | `workspaces/github/ngdpbase-accounting` | `<checkout>/data` |
| jimstest | 5.49.0 | cwillecke (unconfirmed, see below) | `workspaces/github/ngdpbase` | `/Volumes/hd2/jimstest-wiki/data`, pages, attachments and comments in `/Volumes/hd2A/jimstest-wiki/data` |
| The Fairways | 5.48.0 | ngdpsvc | `workspaces/github/fairways-base` | `<checkout>/data` |
| ngdp-encrypted | 5.48.0 | ngdpsvc | `workspaces/github/ngdpbase-encrypted` | `/Volumes/hd2/ngdp-encrypted/data` |
| ngdpbase-addons | 5.48.0 | ngdpsvc | `test-instances/ngdpbase-addons-instance` | `<checkout>/data` |
| ngdpbase-yourphr | 5.48.0 | cwillecke (unconfirmed, see below) | `workspaces/github/ngdpbase-yourphr` | `<checkout>/data` |

- `.env`: in each checkout's root; the migration script sets it to mode 640, owned by `ngdpsvc:ngdp`, which is unconfirmed since. A site's data folder may hold its own `.env` as well, and that one wins over the checkout's ([`bootstrap-env.ts`](https://github.com/jwilleke/ngdpbase/blob/6e2ac4849277b3f54dd4a0384a7d71ecdc41e728/src/bootstrap-env.ts)). Whether a data-folder `.env` exists on each site is unconfirmed. The yourphr checkout had no `.env` on 2026-11-30 and no `PORT` in the one it has now, unconfirmed since.
- One pm2 daemon runs all six sites. Its home is `/Volumes/hd2A/ngdp-pm2/home`. Nothing starts it at reboot.
- Owner user is unconfirmed for three sites. The 2026-12-02 operating guide says all six run as `ngdpsvc` (uid 480, group `ngdp`), and that pm2's `user` column can show `cwillecke` for a site `cwillecke` restarted. A 2026-12-03 board note says an update stopped after Accounting Dev, which then ran as `cwillecke`; that note also puts jimstest and yourphr there. Run the `ps` command above to settle it.
- Updating: `./server.sh update all` pulls, installs, builds and restarts each clean checkout, and rolls back on failure. Since [#2636](https://github.com/jwilleke/ngdpbase/pull/2636) it accepts a checkout owned by another user that the runner can write through its group.
- Backups are unconfirmed. On 2026-12-02 the operating guide listed every site's configured backup folder as unreachable for `ngdpsvc`. Check `ngdpbase.backup.directory` in each site's config.

## Changed since 2026-09-12

Changes that add or alter a component, or change where it runs, from the 555 pull requests merged since. The full list is the [merged pull requests](https://github.com/jwilleke/ngdpbase/pulls?q=is%3Apr+is%3Amerged+merged%3A%3E%3D2026-09-12) and the [CHANGELOG](./CHANGELOG.md).

| Date | Change | PR |
| --- | --- | --- |
| 2026-10-08 | Where it runs: the Docker image and the server need `PUID`/`PGID` and never run as root | [#1694](https://github.com/jwilleke/ngdpbase/pull/1694) |
| 2026-11-01, 2026-11-07 | Where it runs: `server.sh update` pulls, builds, restarts and rolls back; `update all` does it for every PM2 checkout | [#2209](https://github.com/jwilleke/ngdpbase/pull/2209), [#2297](https://github.com/jwilleke/ngdpbase/pull/2297) |
| 2026-12-02 | Where it runs: `update all` accepts a checkout the user can write through its group (service account `ngdpsvc`) | [#2636](https://github.com/jwilleke/ngdpbase/pull/2636) |
| 2026-10-03 | Sign-in: passkeys, enrolled from the profile, sign in with no password | [#1569](https://github.com/jwilleke/ngdpbase/pull/1569) |
| 2026-10-04 | Sign-in: `OidcManager`, the site as an OpenID Connect provider at `/oidc` | [#1584](https://github.com/jwilleke/ngdpbase/pull/1584) |
| 2026-10-11 | Sign-in: sign in with any outside OpenID Connect provider | [#1774](https://github.com/jwilleke/ngdpbase/pull/1774) |
| 2026-11-01 | Sign-in: TOTP second factor | [#2234](https://github.com/jwilleke/ngdpbase/pull/2234) |
| 2026-10-25 | People: `PersonManager` becomes `IdentityManager`; permissions renamed `identity-*` | [#2051](https://github.com/jwilleke/ngdpbase/pull/2051) |
| 2026-11-05 | Access: `PageManager` decides every page write, by system-category policy | [#2257](https://github.com/jwilleke/ngdpbase/pull/2257) |
| 2026-11-08 | Access: every signed-out write is refused unless on a named list | [#2314](https://github.com/jwilleke/ngdpbase/pull/2314) |
| 2026-09-16 | Storage: per-user private stores with owner-only access (vaults) | [#1401](https://github.com/jwilleke/ngdpbase/pull/1401) |
| 2026-10-02 | Storage: `DatabaseManager`, encrypted SQLite (SQLCipher) for add-ons | [#1554](https://github.com/jwilleke/ngdpbase/pull/1554) |
| 2026-10-09 | Storage: the search index is MiniSearch, so a save no longer freezes the site | [#1737](https://github.com/jwilleke/ngdpbase/pull/1737) |
| 2026-10-17 | Add-ons: npm add-ons named in config are installed into the data folder, pinned and verified | [#1833](https://github.com/jwilleke/ngdpbase/pull/1833) |
| 2026-10-28 | Add-ons: one add-on model, the packaged model removed | [#2107](https://github.com/jwilleke/ngdpbase/pull/2107) |

Also new and not in the table: the ICE import and export engine ([#1981](https://github.com/jwilleke/ngdpbase/pull/1981)), `BackupManager` owning every manager's backup ([#1989](https://github.com/jwilleke/ngdpbase/pull/1989)), shared folders ([#2128](https://github.com/jwilleke/ngdpbase/pull/2128)), `ConsentManager` ([#1994](https://github.com/jwilleke/ngdpbase/pull/1994)), `ReviewManager` ([#2082](https://github.com/jwilleke/ngdpbase/pull/2082)) and run-once upgrade checks ([#2313](https://github.com/jwilleke/ngdpbase/pull/2313)).

## Where decisions live

- Decisions about one area are in its [developer guide](./docs/guides/README.md); standing law is in [security-posture.md](./docs/security-posture.md), [audit-posture.md](./docs/audit-posture.md) and [guiding-framework.md](./docs/guiding-framework.md).
- Manager by manager: [MANAGERS-OVERVIEW.md](./docs/architecture/MANAGERS-OVERVIEW.md) and [docs/managers/](./docs/managers/). Its initialisation-order table is out of date (see the note below); read `WikiEngine.ts` for the real order.
- Other architecture notes: [docs/architecture/](./docs/architecture/) (access control, rendering and save pipelines, page metadata, WikiDocument DOM).
- Design docs: [docs/design/](./docs/design/) and [docs/planning/](./docs/planning/), for example [identity model](./docs/planning/identity-model.md), [shared folders](./docs/planning/shared-folders.md) and [authentication](./docs/planning/authentication.md).
- Channel preferences and consent ([#1533](https://github.com/jwilleke/ngdpbase/issues/1533)): the requirements are merged as [channel-preferences-requirements.md](./docs/planning/channel-preferences-requirements.md) ([#2630](https://github.com/jwilleke/ngdpbase/pull/2630)); the design is open in draft [#2644](https://github.com/jwilleke/ngdpbase/pull/2644).
- Deployment: [Deployment.md](./docs/platform/Deployment.md), [domain sites](./docs/platform/deployment/domain-site.md), [SERVER-MANAGEMENT.md](./docs/SERVER-MANAGEMENT.md), [docker/DOCKER.md](./docker/DOCKER.md).
- Why a decision was made is on the issue or pull request that made it. Search the issue number in the changed-since table above.

Known gap: [MANAGERS-OVERVIEW.md](./docs/architecture/MANAGERS-OVERVIEW.md) lists 33 managers in an order that no longer matches `WikiEngine.ts`, and does not mention `DatabaseManager`, `OidcManager`, `AgentTokenManager`, `ShareManager`, `SharedFolderManager`, `ConsentManager`, `ReviewManager`, `FileManager`, `FilterManager`, `RoleManager`, `OrganizationManager`, `SessionStatsManager` and `UpgradeCheckManager` at all.
