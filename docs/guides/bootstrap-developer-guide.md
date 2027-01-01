# Bootstrap developer guide

How an ngdpbase instance comes up: how environment variables are found, which user it runs as, how configuration is layered on top of them, and how a fresh install completes. It is the door for installing and running an instance: the detail pages under `docs/installation/` are listed in [The installation documents](#the-installation-documents). Where a comment in the source disagrees, this document follows the code.

## Standing rules

- `src/bootstrap-env.ts` is the only environment bootstrap. Scripts that need instance paths import it first.
- `PUID` and `PGID` are required on every boot, and the server never runs as root ([#1693](https://github.com/jwilleke/ngdpbase/issues/1693)). See [Run-as user](#run-as-user-puidpgid).
- Nothing is written under the application folder at runtime (`/app` in the image). Only `FAST_STORAGE` and `SLOW_STORAGE` are written ([#1687](https://github.com/jwilleke/ngdpbase/issues/1687), [#1693](https://github.com/jwilleke/ngdpbase/issues/1693)).
- Nothing writes a `.env` except the boot backfills: `NGDPBASE_SESSION_SECRET`, `NGDPBASE_CREDENTIALS_KEY`, `NGDPBASE_BACKUP_KEY` and `NGDPBASE_SHARED_FOLDERS_KEY` when they are absent, a staged restore of the `.env` itself, and, only when the OpenID Connect provider is enabled, `OIDC_AUTH_SERVER_JWKS` and `OIDC_AUTH_SERVER_COOKIE_KEYS`.
- `NGDPBASE_SYSTEM_USER` is required on every boot. `NGDPBASE_ADMIN_PASSWORD` is required for a headless install that would otherwise create the admin on the shipped password, and whenever `ngdpbase.user.security.defaultpassword` is the bare ref `$NGDPBASE_ADMIN_PASSWORD`. An interactive fresh install may boot on the shipped `admin123` and warn.
- A required-setting refusal happens before the admin account is written ([#1953](https://github.com/jwilleke/ngdpbase/issues/1953)): `PUID`/`PGID` in `bootstrap-env.ts`, `NGDPBASE_SYSTEM_USER` in `WikiEngine.initialize()` right after configuration loads, and the headless admin password in `UserManager.initialize()` (`createDefaultAdmin()`), after the managers before it have started. A new refusal goes before the first write too, never after `engine.initialize()`.
- Every required-setting refusal ends with `REQUIRED_SETTINGS_HELP` (`src/utils/requiredSettings.ts`), which points to SETUP.md's [Required settings](../../SETUP.md#required-settings), except one (Known gaps): `ngdpbase.user.security.defaultpassword` set to the bare `$NGDPBASE_ADMIN_PASSWORD` with the variable unset. That section lists each required setting with one line of why; `.env.example` stays the one list of every variable. A new required setting adds its line there and uses the constant.
- Configuration merge and `${VAR}` resolution live in `ConfigurationManager`, not in the env loader.
- Identity of the system principal is the env name; authority is `ngdpbase.system.roles`, resolved live.

## The short version

Three layers, in the order they run:

- 1 __Environment__ — `src/bootstrap-env.ts` loads `.env` files into `process.env` before anything else evaluates.
- 2 __Configuration__ — `ConfigurationManager` merges shipped defaults, each enabled addon's `config/default-config.json`, and instance overrides, then resolves `$VAR` references against that environment at every lookup.
- 3 __Install__ — a `.install-complete` marker gates the setup wizard; `HEADLESS_INSTALL=true` skips it.

Nothing in the codebase __writes__ a `.env` except the boot backfills below: `NGDPBASE_SESSION_SECRET`, `NGDPBASE_CREDENTIALS_KEY`, `NGDPBASE_BACKUP_KEY` and `NGDPBASE_SHARED_FOLDERS_KEY` when absent ([#1194](https://github.com/jwilleke/ngdpbase/issues/1194), [#1524](https://github.com/jwilleke/ngdpbase/issues/1524), [#1876](https://github.com/jwilleke/ngdpbase/issues/1876)), a staged site restore putting back the backup's `.env` (#1876), and, only when `oidc-auth-server.enabled` is true, `OIDC_AUTH_SERVER_JWKS` and `OIDC_AUTH_SERVER_COOKIE_KEYS` ([#1574](https://github.com/jwilleke/ngdpbase/issues/1574), `OidcManager`). Everything else you create by hand from `.env.example`.

`NGDPBASE_SYSTEM_USER` is __required__ on every boot and is never generated: the name of the system principal ([#631](https://github.com/jwilleke/ngdpbase/issues/631), below). An instance without it refuses to start. `NGDPBASE_ADMIN_PASSWORD` is never generated either. It is read only on a boot that creates the bootstrap `admin` account, which happens when the user store has no `admin` (an empty store, or one whose `admin` was removed). An interactive install may use the shipped `admin123` and then warn; a headless install refuses that shipped password.

### What `bootstrap-env.ts` is, and is not

It is the __environment__ bootstrap: layer 1 only. Its job is to populate `process.env` from two `.env` files in a defined precedence, before anything else evaluates, then to become the run-as user (`PUID`/`PGID`, below), apply a staged restore of the instance `.env`, and guarantee `NGDPBASE_SESSION_SECRET`, `NGDPBASE_CREDENTIALS_KEY`, `NGDPBASE_BACKUP_KEY` and `NGDPBASE_SHARED_FOLDERS_KEY` are set, generating each one nothing supplied. It is the single mechanism for all of these, and the first thing that runs in any ngdpbase process.

It is __not__ the whole bootstrap, and importing it does not make a script behave like the app:

| Layer | Lives in |
|---|---|
| Environment | `src/bootstrap-env.ts` |
| Application boot | the bootstrap IIFE in `src/app.ts` — static files → init gate → `listen` → `engine.initialize()` → middleware → routes → ready |
| Engine boot | `WikiEngine.initialize()` — managers in dependency order |
| Install | `InstallService` — the `.install-complete` marker, wizard vs `HEADLESS_INSTALL` |

A script that imports `bootstrap-env` gets the right `FAST_STORAGE`. It still has no `ConfigurationManager`, no managers, and no `${VAR}` resolution.

That gap is not theoretical: `migrate-to-versioning.ts` had it. Adding the import fixed the environment half and left path resolution reading raw JSON with unexpanded `${SLOW_STORAGE}` templates — which is why [#1091](https://github.com/jwilleke/ngdpbase/issues/1091) needed both halves fixed together.

## Layer 1 — environment

### Where `.env` files are read from

`src/bootstrap-env.ts` is imported __first__ in `src/app.ts`. That placement is load-bearing, not stylistic: ES module imports are hoisted and evaluated in order, so a side-effecting module imported first is the only reliable way to populate the environment ahead of every other module's top-level code. Calling `dotenv.config()` inline in `app.ts` would run *after* all of its imports had already been evaluated.

Precedence, highest first:

| # | Source | Notes |
|---|---|---|
| 1 | Ambient environment | Kubernetes `env:`, `PORT=x node …`, shell exports (not under `./server.sh`; see [The shell path](#the-shell-path)) |
| 2 | `<FAST_STORAGE>/.env` | Per-instance, lives on the data volume |
| 3 | `<cwd>/.env` | Repo root |

Started with `node dist/src/app.js` (a container, or `PORT=x node …`), the ambient environment wins so an explicitly-set variable is never silently overridden by a file. Started with `./server.sh`, the files win over the shell; see [The shell path](#the-shell-path).

There is a chicken-and-egg step worth knowing about: `FAST_STORAGE` may itself be declared in the root `.env`. So that file is __parsed but not applied__ first, purely to discover where the per-instance file lives (`resolveInstanceDataDir()` in `bootstrap-env.ts`). Then the per-instance file is applied, then the root file. Because `dotenv` does not overwrite an existing value, first-applied wins — which is why the instance file takes precedence over the root one.

### Why this module exists

`server.sh` has always sourced `.env`, so direct installs were fine. __Containers never did__ — the image runs `node dist/src/app.js` directly and `server.sh` is not even `COPY`ed in, so a `.env` on the data volume was silently inert. Env-ref config values such as `"$NGDPBASE_ADMIN_PASSWORD"` could then only be satisfied by a Secret plus an `env:` block in the deployment manifest: the wrong home for application configuration, and a GitOps change to alter. `bootstrap-env.ts` makes `.env` behave the same however the process is launched.

### The shell path

`server.sh` reaches the same order between the two files by the opposite route, but not the same order against the shell (near the top of `server.sh`):

```bash
# A file the invoking user cannot read (the app keeps data/.env at 640, group-readable) is
# skipped with one warning, not a shell error.
_source_env() {
  if [ ! -r "$1" ]; then
    echo "server.sh: $1 is not readable by $(id -un); skipping it. A restart by a user other than the file's owner does not load its settings." >&2
    return 0
  fi
  set -a
  source "$1"
  set +a
}

# root first
if [ -f "$SCRIPT_DIR/.env" ]; then
  _source_env "$SCRIPT_DIR/.env"
fi

# Source per-instance .env from FAST_STORAGE if present.
# FAST_STORAGE is the operational data directory (sessions, logs, users, config).
# FAST_STORAGE, else the legacy INSTANCE_DATA_FOLDER, finds the file. With neither set there is no
# folder to read (`start` refuses, #3038), so ./data/.env is not read.
_FAST="${FAST_STORAGE:-${INSTANCE_DATA_FOLDER:-}}"
if [ -n "$_FAST" ] && [ -f "$_FAST/.env" ]; then
  # PUID/PGID in data/.env are the app's to read (it warns and carries on when only that
  # file sets them, #2693). Exporting them here would make them look ambient and the
  # mismatch fatal (#1693), so the values from the shell and root .env are put back.
  _had_puid="${PUID+x}"; _keep_puid="${PUID-}"
  _had_pgid="${PGID+x}"; _keep_pgid="${PGID-}"
  _source_env "$_FAST/.env"
  if [ -n "$_had_puid" ]; then PUID="$_keep_puid"; else unset PUID; fi
  if [ -n "$_had_pgid" ]; then PGID="$_keep_pgid"; else unset PGID; fi
  unset _had_puid _keep_puid _had_pgid _keep_pgid
fi
unset _FAST
```

Sourcing order is reversed relative to `bootstrap-env.ts`, and the two agree on the instance file beating the root file: shell assignment overwrites (so last wins), `dotenv` does not (so first wins). They differ against the environment. `_source_env` skips a file the invoking user cannot read, with one warning, and `set -a; source` also overwrites a variable already exported in the shell or given on the `./server.sh` command line, so under `./server.sh` __both files beat the shell__. A direct `node dist/src/app.js` start keeps whatever is already in the environment, because `dotenv` never overwrites. After the per-instance file, `server.sh` restores the `PUID` and `PGID` that the shell or the root `.env` had, so ids set only in `<FAST_STORAGE>/.env` stay the app's to read and produce the [#2693](https://github.com/jwilleke/ngdpbase/issues/2693) warning instead of a refusal. Whether `server.sh` should let the shell win is tracked in [#2456](https://github.com/jwilleke/ngdpbase/issues/2456).

When launched via `server.sh`, both files are already in the ambient environment by the time node starts (with the file values, shell exports they overwrote included), so the file-loading half of `bootstrap-env.ts` finds nothing to conflict with. The session-secret guarantee below still runs. The file loading earns its keep in containers.

### The session secret guarantee

`ngdpbase.session.secret` is the key express-session signs the session cookie with; whoever holds it can forge a signed-in session. It ships in `app-default-config.json` as the literal `ngdpbase-session-secret-change-in-production`, and until [#1194](https://github.com/jwilleke/ngdpbase/issues/1194) the code fell back to that same literal — so an instance that set neither `NGDPBASE_SESSION_SECRET` nor a config override signed every session with a string anyone can read. Two live instances were found doing so, and nothing said so.

The rule now: __`NGDPBASE_SESSION_SECRET` MUST be defined in `.env`__, and `bootstrap-env.ts` makes that true rather than waiting for an operator. After the two `.env` files load, `ensureSessionSecret()` (`src/utils/sessionSecret.ts`) runs:

- 1 Set and not a placeholder — used as-is, nothing written. A Kubernetes deployment injecting it from a Secret never touches the volume.
- 2 Blank in the environment but present in `<FAST_STORAGE>/.env` — that line is used. This covers a launcher that passed the variable empty (compose `${VAR:-}`, `docker run -e VAR=`), which `dotenv` then refuses to override; without this step every such boot would generate again and sign everyone out.
- 3 Otherwise a 32-byte random value is generated, appended as one line to `<FAST_STORAGE>/.env` (the file is created `0600` if new; the next start sets it to `0640`, below), and set in `process.env`. `app.ts` logs one `warn` line on that boot naming the file. Silent thereafter.

Two cases refuse to start, before the logger exists, with the reason on stderr: a __placeholder__ value (the shipped literal, `change-me-in-production`, and the example values older docs carried) — rewriting a line the operator wrote would be more invasive than telling them — and a __failed append__ (read-only volume, permissions), because the rule cannot be made true.

`app.ts` reads the secret from `process.env` alone (`resolveSessionSecret`), never from the config key. The shipped config value is therefore never what signs a cookie. Rotating the variable signs every user out and nothing else; the sessions themselves live in `<FAST_STORAGE>/sessions` and are reaped by TTL.

The repo-root `.env` is never written. It is shared by every instance launched from the checkout, and the per-instance file is the documented home for machine-specific secrets.

The same helper (`ensureInstanceEnvSecret` in `src/utils/instanceEnvSecret.ts`) backfills `NGDPBASE_CREDENTIALS_KEY` on every boot when it is absent ([#1524](https://github.com/jwilleke/ngdpbase/issues/1524)): it signs the credentials store and encrypts TOTP seeds, and it has no config key. When `oidc-auth-server.enabled` is true, `OidcManager.ensureKeys` backfills `OIDC_AUTH_SERVER_JWKS` and `OIDC_AUTH_SERVER_COOKIE_KEYS` the same way ([#1574](https://github.com/jwilleke/ngdpbase/issues/1574)). A failed append of the credentials key refuses boot, as for the session secret; it has no placeholder list, so any non-blank value is used. A failed append of the OpenID Connect keys does not stop the boot: the provider is not started and `OidcManager` is marked degraded.

`NGDPBASE_BACKUP_KEY` is backfilled the same way ([#1876](https://github.com/jwilleke/ngdpbase/issues/1876), "one thing to save"): every site has one, and every backup is encrypted under it. The generated line's comment says to save a copy off the server; Admin → Backup shows its fingerprint, and a dashboard banner stays until an admin confirms it is saved (`ngdpbase.backup.key-saved-fingerprint`). __On a new server, put the saved key in the `.env` before the first start__: otherwise the site makes its own, and that line must be replaced with the saved one (and the server restarted) before a backup can be restored.

`NGDPBASE_SHARED_FOLDERS_KEY` is backfilled the same way ([#2124](https://github.com/jwilleke/ngdpbase/issues/2124)): it is the organization's key that every shared folder's own key is wrapped under, and `SharedFolderManager` reads it once at start. A failed append refuses boot, as for the credentials key.

Before the backfills, a staged site restore of the `.env` is applied (`applyInstanceEnvAtStart`, `src/utils/instanceEnvBackup.ts`; the manifest is found with `siteRestoreFileAtBoot`, before the configuration loads): the backup's file takes the live one's place, kept as `.env.pre-restore`, with the live `NGDPBASE_BACKUP_KEY` and `NGDPBASE_DATABASE_KEY` lines carried over, and the environment is reloaded from it — every variable the old instance file set is replaced, never one set in the ambient environment, and the root `.env` fills what is left.

### Every entry point loads it

`bootstrap-env.ts` is the __single__ mechanism, and every entry point that touches instance data imports it: `src/app.ts`, `mcp-server.ts`, and every script under `scripts/` that reads pages, attachments, users, or config.

You can check that claim rather than trust it — this finds any data-touching script missing the import, and should print only `scripts/build-types-package.ts`, a false match on `WikiEngine` in the add-on template text it generates:

```bash
for f in scripts/*.ts; do
  grep -q 'FAST_STORAGE\|SLOW_STORAGE\|ConfigurationManager\|WikiEngine\|storagedir' "$f" \
    && ! grep -q bootstrap-env "$f" && echo "MISSING: $f"
done
```

That was not always true, and the ways it failed are worth knowing:

- `npm run mcp` loaded no `.env` at all. It builds a `WikiEngine` whose `ConfigurationManager` falls back to `./data`, so launched from an MCP client — which has no reason to export `FAST_STORAGE` — it operated on the wrong instance entirely.
- Eight npm scripts used `tsx --env-file-if-exists=.env`, which reads only the root file and silently ignores `<FAST_STORAGE>/.env`.
- `app.ts` carried a second hand-rolled parser that duplicated `bootstrap-env` and could never fire.

All three were consolidated in `3d8ef679` ([#1088](https://github.com/jwilleke/ngdpbase/issues/1088)). The repo-only tools — `check-csrf-fetch`, `check-docs-coverage`, `generate-docs-index`, `version`, `create-addon`, `build-types-package` — deliberately load nothing; they read the tree they are run in. Loading `bootstrap-env` would make them refuse without `PUID` (the run-as check) and backfill instance secrets, and neither belongs in a tool that touches no instance ([#1829](https://github.com/jwilleke/ngdpbase/issues/1829)).

__If you add an entry point that reads instance data, import `bootstrap-env` first.__ Without it the process skips the `.env` loading and the #3038 storage rules: it does not refuse when no data folder is set, and it can read or write the wrong folder.

__Every entry point that starts a `WikiEngine` needs `NGDPBASE_SYSTEM_USER`__ ([#1953](https://github.com/jwilleke/ngdpbase/issues/1953)): `WikiEngine.initialize()` refuses without it, before any manager writes. Outside `app.ts` those are `mcp-server.ts` (`npm run mcp`), `scripts/backfill-page-author.ts`, `scripts/lib/pageMigration.ts` (used by `fix-page-markdown.ts` and `strip-stray-frontmatter.ts`), `scripts/maintain-versions.ts` (`npm run maintain:*`), `scripts/restart-audit-chain.ts` (`npm run audit:restart-chain`) and `scripts/retrust-credentials.ts`. Each imports `bootstrap-env`, so it gets the variable from the instance's `.env`, where the server already needs it; run one against an instance whose principal is set only by its launcher, and set the variable in that shell. Two load no `.env` and set it themselves: the CI Smoke Tests step (`ci-system`) and `scripts/smoke-test.sh` (`system` unless already set). Tests get `system` from `vitest.setup.ts`.

## Layer 2 — configuration

### Merge order

- 1 `config/app-default-config.json` — shipped defaults, read-only, in the image
- 2 Each enabled addon's `config/default-config.json` — folded in when `ngdpbase.addons.<slug>.enabled` is true (`src/utils/addonConfigLayer.ts`)
- 3 `<FAST_STORAGE>/config/<INSTANCE_CONFIG_FILE>` — instance overrides; the filename defaults to `app-custom-config.json` and is overridable via `INSTANCE_CONFIG_FILE` (`ConfigurationManager`'s constructor)
- 4 Environment-owned keys, checked before the merged config on every `getProperty` call

### Environment-owned keys

Seven keys are __owned by the environment__, declared in `ngdpbase.config.env-keys` and existing for Docker/Traefik/k8s deployments where editing a config file is awkward — or impossible, as in a fresh headless boot onto an empty volume:

| Env var | Config key |
|---|---|
| `NGDPBASE_BASE_URL` | `ngdpbase.application.base-url` |
| `NGDPBASE_HOSTNAME` | `ngdpbase.hostname` |
| `NGDPBASE_HOST` | `ngdpbase.server.host` |
| `NGDPBASE_PORT` | `ngdpbase.server.port` |
| `NGDPBASE_SESSION_SECRET` | `ngdpbase.session.secret` |
| `NGDPBASE_APP_NAME` | `ngdpbase.application-name` |
| `NGDPBASE_SYSTEM_USER` | `ngdpbase.system.principal` |

The governing rule is __a key is owned by exactly one layer, never both__. These seven are the environment's, so:

- They are __always read-only__ on `/admin/configuration`, whether or not the variable is currently set — shown with an `Environment` badge naming the variable. A write is refused with a `409`.
- The value shipped in `app-default-config.json` for such a key is a __boot fallback__, not a setting. It exists so a fresh install comes up. For `ngdpbase.session.secret` the shipped value is never used at all: the guarantee above sets the variable before configuration is read.
- To change one: set the variable in `.env` and restart. Nothing here writes `.env`, by design — except the boot backfills (session secret, credentials key, backup key, shared-folders key, and the OpenID Connect keys when that provider is enabled), each one line, once, and only when that variable is absent.

`ngdpbase.application.base-url` is the one asymmetry: it may equally be set in `app-custom-config.json` — the install wizard writes it there — so its UI copy names both routes. It is listed because `docker-compose-traefik.yml` composes it at deploy time and `InstallService` names the variable as the alternative for headless installs, so the environment must remain a valid source.

This replaced a hardcoded map inside `getProperty` that nothing outside could see, which is how the admin screen came to accept and persist edits that could never take effect ([#1089](https://github.com/jwilleke/ngdpbase/issues/1089), `a1c0d38c`).

### The system principal

`NGDPBASE_SYSTEM_USER` names the identity the server acts under when no user is behind the work — boot-time seeding, retention purges, scheduled reindexes — and is the actor those actions carry in the audit log ([#631](https://github.com/jwilleke/ngdpbase/issues/631)). The decision splits identity from authority:

- __Identity lives in `.env`.__ `ngdpbase.system.principal` ships as the bare env-ref `$NGDPBASE_SYSTEM_USER`. A bare ref throws when the variable is unset (the table below), and `WikiEngine.initialize()` reads the key right after configuration loads and before any manager writes (`systemPrincipalFromConfig()`, the same rule the PIP uses), so an instance with no named principal refuses to start, with a message naming the variable, before the bootstrap admin or anything else is written ([#1953](https://github.com/jwilleke/ngdpbase/issues/1953)). `.env` is not reachable from `/admin/configuration`, so the name cannot be changed through a form. The name is __reserved__: `UserManager.createUser` refuses it with the same reason as a taken username, so no user can hold it.
- __Authority lives in the role catalog.__ `ngdpbase.system.roles` ships as `["admin"]`. When a background job asks a permission question, the name resolves to those roles at that moment (`PolicyInformationPoint.systemSubject()`) and policy answers — the same door as any request, per P2 in [security-developer-guide.md](security-developer-guide.md). No roles are carried in a job context, so there is nothing for a caller to widen; and a request that enqueues work with no identity runs it as `Anonymous`, never as the principal.

It is a name, not an account: no login, no password, no user record. Pick one that reads as the machine, not a user.

__In the Docker image the name is baked.__ `docker/Dockerfile` sets `ENV NGDPBASE_SYSTEM_USER=system` beside `HEADLESS_INSTALL=true`, so every container built from the image — and every image built `FROM` it, geohazardwatch included — comes up without a manifest change, and a deployment overrides it with its own `env:` value. The refusal therefore applies to direct installs; a container always has a name, and that name is a choice made in the image rather than a fallback the code invented.

### Env references inside config values

__Inside a map or list too ([#1889](https://github.com/jwilleke/ngdpbase/issues/1889)).__ The bare `$VAR` form and the `$$` escape apply to every string at any depth of an object, map or array value (an add-on's account map), by the same strict rule; an unset variable throws naming the full path (`ngdpbase.addons.accounting.accounts.checking.account-number`). The brace form applies to a top-level value only. A secret inside a map is hidden by a path entry in `ngdpbase.config.sensitive-values`, with `*` for a map key; see [configuration-developer-guide.md](configuration-developer-guide.md#standing-rules).

Any config value may reference an environment variable. Resolution happens __at lookup time__, per `getProperty()` call — not at config load — so a test that mutates `process.env` mid-run sees the new value on the next read (`ConfigurationManager.resolveEnvRef()`).

There are three forms, with deliberately different failure modes:

| Form | Example | On unset variable |
|---|---|---|
| Bare, whole-value | `"$NGDPBASE_ADMIN_PASSWORD"` | __Throws__, naming the variable and the config key that referenced it |
| Brace, embedded | `"${SLOW_STORAGE}/pages"` | __Silent__ — leaves the placeholder intact |
| Escape | `"$$literal"` | Resolves to `"$literal"` |

The asymmetry is intentional. A bare whole-value ref is how a __secret__ is supplied, and a missing secret should stop the boot with an actionable message rather than fall back to something. The error is written for the operator:

```text
Config secret `NGDPBASE_ADMIN_PASSWORD` referenced by
`ngdpbase.user.security.defaultpassword` but env var is unset.
Add `NGDPBASE_ADMIN_PASSWORD=...` to your .env (or k8s Secret) and restart.
```

The brace form is legacy behaviour preserved for __path templates__, where an unresolved placeholder surfaces loudly at filesystem use-time anyway (`"${UNSET}/sessions"` throws `ENOENT` when something tries to use it). Both forms increment audit counters used for a boot-time summary log.

### The listen port

`app.listen` binds at boot step 3, before `engine.initialize()` at step 4 — deliberately, so the process accepts connections and serves the maintenance page while the engine indexes. There is therefore no `ConfigurationManager` to ask when the socket is bound, which is why the port has its own small resolver (`src/utils/resolveListenPort.ts`):

`PORT` → `NGDPBASE_PORT` → `ngdpbase.server.port` → `3000`

`PORT` wins because containers set it. The config key is consulted through the manager's own file read and merge (`loadMergedConfigSync()` in `src/utils/addonConfigLayer.ts`: shipped defaults, enabled add-ons' defaults, the instance file) — but no `${VAR}` resolution and no env-key override handling, since duplicating those would be a second config implementation rather than a bridge.

A value that is not a valid port is skipped rather than fatal, and resolution continues to the next source: refusing to boot over a typo would be worse than ignoring it, and a bad `PORT` must not discard a good configured value.

Until `a47f6932` ([#1090](https://github.com/jwilleke/ngdpbase/issues/1090)) `app.listen` read `PORT` alone and never consulted the key at all, while a separate expression resolved a "port" through the config layer for the startup banner — so the two could disagree, and the config screen could report a port the server was not listening on.

## Layer 3 — install

Installation state is a `.install-complete` marker file in `FAST_STORAGE` (`InstallService.isInstallComplete()`). Its absence means the setup wizard at `/install` is required, except that a site set up before the marker existed (base URL configured, and a custom config or a page it did not ship with) is given one at start-up (`InstallService.markExistingSiteInstalled()`, [#1410](https://github.com/jwilleke/ngdpbase/issues/1410)).

### Interactive

A fresh instance with no marker serves the wizard. `UserManager.initialize()` creates the bootstrap `admin` account on a boot that finds no `admin` in the user store.

### Headless

`HEADLESS_INSTALL=true` skips the wizard entirely (`app.ts`, and `InstallService.processHeadlessInstallation()`): on the first request that finds no marker, it writes the marker, done. Required pages are not copied there: `PageManager` seeds them at the end of engine start-up, headless or not ([#1405](https://github.com/jwilleke/ngdpbase/issues/1405), [#1406](https://github.com/jwilleke/ngdpbase/issues/1406)). The operator supplies `<FAST_STORAGE>/config/app-custom-config.json` beforehand — via volume mount or ConfigMap — or relies on the env-var overrides above. __No template config is seeded__; there is no `*.example` file to copy.

### Fresh-clone helper

```bash
./server.sh setup --config /path/to/app-custom-config.json
```

Installs dependencies, builds, copies the supplied config into `<FAST_STORAGE>/config/app-custom-config.json`, exports `HEADLESS_INSTALL=true`, and starts the server (the `setup)` branch of `server.sh`). Without `--config` it is just install + build + start, and the wizard is reachable.

### The bootstrap admin password

`ngdpbase.user.security.defaultpassword` ships as the literal `"admin123"`. It is applied __only__ on a boot that creates the bootstrap `admin` account (no `admin` in the user store), and is read inside `createDefaultAdmin()` rather than at startup — so an instance that already has an admin never resolves it. That indirection is deliberate: if the key were read on every boot, an install whose operator points it at an env-ref would refuse to start once the variable was removed, even though the value would never be used.

To supply it from the environment instead, set the key to `"$NGDPBASE_ADMIN_PASSWORD"` in `app-custom-config.json` and put the value in `.env`. Because that is a bare ref, an unset variable then stops the boot rather than quietly falling back.

`isAdminUsingDefaultPassword()` drives a startup warning banner that persists until the password is changed.

The refusal is real and enforced in `assertHeadlessBootstrapPassword()` (`src/utils/headlessAdminPassword.ts`), called from `UserManager.createDefaultAdmin()` — which runs only on a boot that finds no `admin` account, so an existing deployment is unaffected by a restart. It refuses when the resolved password is absent or still the shipped one, catching both "variable unset" and "operator never changed the config".

Until `#1087` this was documentation without implementation: the comment claimed a headless install refused, while the key shipped as the literal `admin123` and a hardcoded fallback matched it — so an unattended deploy came up on a credential published in this repository, failing open where the docs said it failed closed.

## Setting `.env` values

__By hand__, except the boot backfills. Those append one line each to `<FAST_STORAGE>/.env`, only when the variable is absent: `NGDPBASE_SESSION_SECRET` ([#1194](https://github.com/jwilleke/ngdpbase/issues/1194), `bootstrap-env.ts`), `NGDPBASE_CREDENTIALS_KEY` ([#1524](https://github.com/jwilleke/ngdpbase/issues/1524), same module), `NGDPBASE_BACKUP_KEY` ([#1876](https://github.com/jwilleke/ngdpbase/issues/1876), same module), `NGDPBASE_SHARED_FOLDERS_KEY` ([#2124](https://github.com/jwilleke/ngdpbase/issues/2124), same module), and, only when the OpenID Connect provider is enabled, `OIDC_AUTH_SERVER_JWKS` and `OIDC_AUTH_SERVER_COOKIE_KEYS` ([#1574](https://github.com/jwilleke/ngdpbase/issues/1574), `OidcManager`). Everything else is yours to set. (Test fixtures also write, to scratch paths.)

`.env` is gitignored (`.gitignore:68-71` ignores `.env` and `.env.*` while keeping `!.env.example`). Copy the template and fill it in:

```bash
cp .env.example .env
```

### How values reach each implementation

ngdpbase has one environment mechanism, `bootstrap-env.ts`. It does not know or care how it was launched. Every implementation hands it values the same two ways — the ambient environment, and `.env` files — and the ambient environment wins, except under `./server.sh`, where both `.env` files beat the shell (see [The shell path](#the-shell-path)).

| Implementation | Ambient environment comes from | `.env` read at boot | To change a value |
|---|---|---|---|
| Bare metal (`server.sh`) | `server.sh` sources `<checkout>/.env`, then `<FAST_STORAGE>/.env`, into the shell | both, already in the environment | edit the file, `./server.sh restart` |
| Docker (compose or `docker run`) | compose `environment:`, `docker run -e`, and the image's own `ENV` lines | `<FAST_STORAGE>/.env` on the mounted data volume (`/app/data/.env`) | edit the volume's `.env` or the compose file, restart the container |
| Kubernetes | the Deployment: `envFrom:` a ConfigMap and a Secret, or `env:` entries (`secretKeyRef` for secrets) | `/app/data/.env` on the persistent volume | edit the volume's `.env` and restart the pod, or change the ConfigMap/Secret and roll the deployment |

Rules that follow from this, for every implementation:

- __Read once, at startup.__ A changed `.env` or Secret takes effect on the next restart, never live.
- __The ambient environment beats the file__, except under `./server.sh`, where the files beat the shell. Elsewhere a variable set in the Deployment or compose file cannot be changed by editing `.env`; remove it from the launcher first.
- __The image carries no `.env`.__ A checkout's `.env` (yours, jimstest's) never reaches a container. Per-instance values live on the instance's own data volume or in its launcher.
- __Names are exact.__ There are no aliases: `SESSION_SECRET` is not `NGDPBASE_SESSION_SECRET`, and a misnamed variable is silently unused ([#1678](https://github.com/jwilleke/ngdpbase/issues/1678)). An `optional: true` `secretKeyRef` hides a Secret that does not exist, so check the name in `.env.example`.
- __Missing secrets are generated, not required.__ The boot backfills write `NGDPBASE_SESSION_SECRET`, `NGDPBASE_CREDENTIALS_KEY`, `NGDPBASE_BACKUP_KEY` and `NGDPBASE_SHARED_FOLDERS_KEY` into the instance `.env` when nothing supplied them, so a fresh volume works; supply them yourself only to manage them (rotation, a GitOps-held Secret).

Which of those homes a *new* variable belongs in is decided by what it is — see [Where a new variable goes](#where-a-new-variable-goes).

### The intended split

- __`.env`__ — secrets and machine-specific paths. Never committed.
- __`app-custom-config.json`__ — instance settings. May *reference* a secret with `"$VAR"` rather than containing it.

That split is what lets an instance config be committed or managed by GitOps while the secrets stay out of it.

### Keys worth knowing

| Variable | Purpose |
|---|---|
| `FAST_STORAGE` | Operational data: sessions, logs, users, search index, config, and the per-instance `.env` |
| `SLOW_STORAGE` | Bulk content: pages, attachments, backups. May be a NAS or cold-storage mount |
| `INSTANCE_DATA_FOLDER` | Legacy alias for `FAST_STORAGE`, still honoured as a fallback |
| `INSTANCE_CONFIG_FILE` | Overrides the instance config filename |
| `PORT` | Listen port, default 3000 |
| `NODE_ENV` | `production` turns on secure session cookies by default |
| `NGDPBASE_ADMIN_PASSWORD` | Only used when the config key points at it (see above) |
| `NGDPBASE_SESSION_SECRET` | Signs the session cookie. Generated into `<FAST_STORAGE>/.env` on first boot if absent; set it yourself only to manage it. Placeholders are refused |
| `NGDPBASE_CREDENTIALS_KEY` | Signs the credentials store and encrypts TOTP seeds. Generated into `<FAST_STORAGE>/.env` on first boot if absent. No config key |
| `NGDPBASE_DATABASE_KEY` | The SQLCipher key of the application database and every add-on database, when `ngdpbase.database.provider` is `sqlite`. Never generated and never a config key: set it yourself, and keep a copy off the server. Missing or wrong on an encrypted database, the site starts in maintenance mode (see below) |
| `NGDPBASE_SHARED_FOLDERS_KEY` | The organization's key every shared folder's own key is wrapped under (#2124). Generated into `<FAST_STORAGE>/.env` on first boot if absent, read once at start by SharedFolderManager. No config key. Admin → Backup asks for a saved copy of `.env` until an admin confirms one that holds it. Changed or lost, the shared folders do not open (the dashboard says so) |
| `NGDPBASE_BACKUP_KEY` | The key every backup is encrypted under: the document, every file archive, the `.env` copy and the databases. Its own value, never the database key. Generated into `<FAST_STORAGE>/.env` on first boot if absent (#1876); save a copy off the server. Never in a backup itself |
| `OIDC_AUTH_SERVER_JWKS` | OpenID Connect signing keys. Generated into the instance `.env` only when `oidc-auth-server.enabled` is true |
| `OIDC_AUTH_SERVER_COOKIE_KEYS` | OpenID Connect cookie keys. Same gate as the JWKS |
| `PUID` / `PGID` | The user and group the server runs as. Required; never 0. Standard default `1000` / `1000` ([#1693](https://github.com/jwilleke/ngdpbase/issues/1693)) |
| `HEADLESS_INSTALL` | `true` skips the setup wizard |
| `NGDPBASE_SYSTEM_USER` | Name of the system principal ([#631](https://github.com/jwilleke/ngdpbase/issues/631)). Required on a direct install; the Docker image bakes `system` |

Storage rules, decided by the operator on [#1190](https://github.com/jwilleke/ngdpbase/issues/1190#issuecomment-8030034803) and [#3038](https://github.com/jwilleke/ngdpbase/issues/3038) (2026-12-24):

- __`FAST_STORAGE`__ is required. Startup refuses, in every environment and not only inside a git checkout, only when both `FAST_STORAGE` and `INSTANCE_DATA_FOLDER` are unset or blank (`""`).
- __`INSTANCE_DATA_FOLDER` alone__ is accepted as `FAST_STORAGE`, with one clear deprecation warning, so legacy deployments that set only `INSTANCE_DATA_FOLDER` keep booting. The Docker image bakes `FAST_STORAGE=/app/data` and does not set `INSTANCE_DATA_FOLDER`. When `INSTANCE_DATA_FOLDER` is unset or blank, it aliases the resolved `FAST_STORAGE`.
- __`SLOW_STORAGE`__, when unset or blank, defaults to the resolved `FAST_STORAGE` (`process.env.SLOW_STORAGE` is set to it once at boot), with one clear startup warning, so a single-drive setup can leave it unset or point both at the same path.

### A missing or wrong database key

When `NGDPBASE_DATABASE_KEY` is missing or wrong on an encrypted application database (or the file is damaged, or a migration fails), the process stays up in maintenance mode ([#1892](https://github.com/jwilleke/ngdpbase/issues/1892)) instead of exiting:

- visitors get only the site's maintenance message, `ngdpbase.features.maintenance.message`, with a 503 (the one maintenance door, [#1906](https://github.com/jwilleke/ngdpbase/issues/1906); see [the managers guide](managers-developer-guide.md#maintenance-mode-has-one-owner));
- administrators sign in at `/login` and reach `/admin`, where the notification "Critical: the application database is not available" names the fix;
- the fix is to set or correct the key in `<FAST_STORAGE>/.env` (or the deployment's environment) and restart. Nothing is opened unencrypted in the meantime, nothing is migrated, and no job or backup runs against a substitute.

A database with no key that has never been encrypted still opens unencrypted, with the warning: the key can't be told missing from never set. The details are in [DatabaseManager.md](../managers/DatabaseManager.md#when-the-application-database-cant-be-opened-maintenance-mode).

### When the site starts in maintenance mode

Something an administrator can fix never stops the process: the site boots into maintenance mode instead, through the one door every manager uses, `engine.maintenance` ([#1906](https://github.com/jwilleke/ngdpbase/issues/1906); the API is in [the managers guide](managers-developer-guide.md#maintenance-mode-has-one-owner)). The boot paths that use it: a missing or wrong database key (above), a broken audit provider with `ngdpbase.audit.on-failure` `refuse-boot`, an `ngdpbase.audit.events` entry with no valid `on-failure`, a malformed name, or an event nothing emits, a site-critical add-on that did not load, an unusable TLS certificate or key, and an outbound range that does not parse. The admin switch, left on before a restart, is entered again at boot.

- Visitors get the maintenance page and a 503 with the site's maintenance message (`ngdpbase.features.maintenance.message`, any text) and estimate (`…estimated-duration`), never the reason. `/health/readiness` gives the same message only.
- The page's title and heading name the site from `ngdpbase.application-name`.
- Administrators sign in at `/login` and reach `/admin`, which lists every reason; the startup log has them too. Everything else stays closed, for administrators as well, until the cause is fixed and the server restarted.

### Where a new variable goes

Three files can carry an environment variable, and they are not interchangeable. `.env` never leaves the machine it is on: a value added there reaches jimstest and nothing else. The Docker image does travel — geohazardwatch is built `FROM` it, and Renovate, `auto-tag.yml`, `publish-image.yml` and Flux carry every release to the pods without a hand touching them — so a value the image carries is the only kind that propagates on its own. Decide by what the value is:

| Kind of value | `.env.example` | `docker/Dockerfile` `ENV` | The deployment's environment |
|---|---|---|---|
| Same for every container and not secret — `HEADLESS_INSTALL`, `NGDPBASE_SYSTEM_USER`, `FAST_STORAGE` | yes | __yes__ | only to override |
| Differs per instance — `NGDPBASE_BASE_URL`, `NGDPBASE_HOSTNAME`, `PORT` | yes | no | yes: `docker/k8s/configmap-env.yaml` (from the shipped `.example`) |
| Secret — `NGDPBASE_SESSION_SECRET`, `NGDPBASE_ADMIN_PASSWORD`, an SMTP password | yes, as a commented placeholder | __never__ — the image is public on GHCR | yes: `docker/k8s/secrets.yaml` (from the shipped `.example`) |

"The deployment's environment" is whatever the launcher hands the container. The shapes this repo ships and documents: `docker/docker-compose.yml`'s `environment:` block for compose, and for Kubernetes the two flat bags in `docker/k8s/` — `configmap-env.yaml` for non-secrets and `secrets.yaml` for secrets, both injected with `envFrom:` — per [`docker/HEADLESS-DEPLOYMENT-NOTES.md` §10](../../docker/HEADLESS-DEPLOYMENT-NOTES.md). Each is a flat key=value bag, the same shape as `.env`, so a new per-instance variable is one line in the ConfigMap or Secret and a roll of the deployment. An inline `env:` entry on the Deployment is the per-pod override, not the home.

`.env.example` documents every variable the app reads, so the first column is always yes. The Dockerfile carries only the values that are safe and identical everywhere; as of [#631](https://github.com/jwilleke/ngdpbase/issues/631) that is four lines. The lesson behind this table: #631 made a value a hard boot requirement and put it only in `.env`, which is per-instance by design — so the first release carrying it would have refused to boot on every pod. Baking it into the image put it back on the path that propagates.

### Multiple instances on one machine

Instance separation is environment-driven rather than first-class: give each instance its own `FAST_STORAGE`, `SLOW_STORAGE`, `PORT`, and optionally `INSTANCE_CONFIG_FILE`. `server.sh` refuses to start a second instance on an occupied port and keeps `<checkout>/.ngdpbase.pid`; the server's own single-instance lock is `<os.tmpdir()>/ngdpbase-<hash of the checkout>.pid` ([#1687](https://github.com/jwilleke/ngdpbase/issues/1687)), so two servers never share one checkout.

__`./server.sh` or `node dist/src/app.js`__ (operator, 2026-10-18). Both are supported; they guard against different things.

- __`./server.sh` is for a long-running instance on a machine__ (jimstest, The Fairways, the temp build): it runs the server under pm2, sources `<checkout>/.env` then `<FAST_STORAGE>/.env`, warns and offers a rebuild when `dist/` is older than `src/`, and keeps one pm2 daemon. It exists because several servers and pm2 daemons for one instance used to run at once and fight over the same files and port ([#167](https://github.com/jwilleke/ngdpbase/issues/167)), so `stop` kills by pm2 name, by any `node …/dist/src/app.js` under the checkout's path, and by the port's listener if that listener runs from the checkout. Use it, never `pm2` or `kill` by hand, for those instances.
- __Two ways `server.sh` can reach the wrong instance:__ the pm2 name is the instance's `ngdpbase.application-name` (then `PROJECT_NAME`, then the folder name), so two instances that keep the shipped `ngdp-instance` share one pm2 name and a `stop` of one removes the other ([#1878](https://github.com/jwilleke/ngdpbase/issues/1878)); and its path match is a prefix, so a `stop` in a checkout also kills servers started from that checkout's worktrees (`.claude/worktrees/…`).
- __The server guards itself now:__ it holds a single-instance lock per checkout in the system temp directory ([#1687](https://github.com/jwilleke/ngdpbase/issues/1687)), and a second server on a port already in use fails to start (`EADDRINUSE`). So `node dist/src/app.js`, with that instance's own `FAST_STORAGE`, `SLOW_STORAGE` and `PORT`, cannot collide with another instance. It is what the container image and CI run, and what a throwaway instance (an E2E run, an agent's worktree) should use: started in the foreground or with its PID kept, and stopped by that PID.

__Each instance has its own identity__ (operator, 2026-10-18, [#1878](https://github.com/jwilleke/ngdpbase/issues/1878)): its own `ngdpbase.application-name`, `ngdpbase.favicon-path` and `ngdpbase.application.base-url`, set in that instance's `.env` or `app-custom-config.json`, never in a repository.

- __Name:__ shown in the header and title, typed to confirm a database restore, and the passkey label.
- __Base URL:__ links in email and sign-in redirects are built from it, and its __hostname__ is the passkey scope. A port of its own is not enough: give each instance its own hostname, e.g. `http://jimstest.localhost:3000`, `http://fairways.localhost:2121`. Set it before anyone enrols a passkey, because changing the hostname orphans every passkey on that instance.
- __Favicon:__ there is no per-instance folder for one, so an inline `data:image/svg+xml,…` URI is fine. `ngdpbase.favicon-path` only counts when set in the instance's own config, and it is also used as the site logo.

## Run-as user (PUID/PGID)

The user the server runs as is a setting, the same on bare metal, Docker and Kubernetes ([#1693](https://github.com/jwilleke/ngdpbase/issues/1693), operator 2026-10-08). `bootstrap-env.ts` loads the environment and the `.env` files, then — before anything is written — runs `becomeRunAsUser()` (`src/utils/runAsUser.ts`):

| Started as | What happens |
| --- | --- |
| `PUID` or `PGID` unset, not a number, or `0` | Refuses to start and says what to set. Never falls back to root |
| root (a plain `docker run`, the shipped Compose file, a pod without `runAsUser`) | Walks the whole of `FAST_STORAGE` on every start and gives each entry that isn't `PUID:PGID` to them, then switches to that group and user. An entry that can't be changed (a read-only ConfigMap file mounted inside, a filesystem that maps owners, such as NFS) is skipped and reported by path and error code, never the end of the walk, so an interrupted hand-over finishes on the next start ([#1695](https://github.com/jwilleke/ngdpbase/issues/1695)). Once everything is theirs, a start only reads owners. The LinuxServer.io pattern, done in the app |
| `PUID:PGID` already (bare metal, Compose `user:`, Kubernetes `runAsUser`) | Starts |
| any other non-root user | Refuses, naming both ids and what to set |
| any other non-root user that is a member of the `PGID` group, running an offline repair script that opted in with `--as-group-member --apply`, or with `--as-group-member` alone when the script writes nothing (`files:migration:dry`, `files:migration:copy -- --dry`, [#3548](https://github.com/jwilleke/ngdpbase/issues/3548)) | Warns, naming both ids, and continues as the user it is; new files get mode `660` in group `PGID` ([#2917](https://github.com/jwilleke/ngdpbase/issues/2917)). The server never opts in, so it still refuses, and so does an account outside the group |
| any other non-root user, with `PUID` and `PGID` set only in the instance `.env` (neither in the environment it was started with) | Warns, naming the file, its ids and the real ones, and starts as the user it is. That file is the service user's own (`0640`: the group can read it, not write it), so whoever restarts the server often cannot fix it ([#2693](https://github.com/jwilleke/ngdpbase/issues/2693)) |

After the switch, when `SLOW_STORAGE` is set and that folder already exists, it must be writable or the server refuses (`src/utils/runAsUser.ts`); it is never re-owned, since it can be a NAS holding tens of thousands of files.

Where to set them:

- __Bare metal:__ the repo or instance `.env`, as your own ids (`id -u`, `id -g`; macOS typically `501` / `20`). `.env.example` ships `1000` / `1000`.
- __Docker Compose:__ `docker/.env` (`PUID` / `PGID`, read by `docker-compose.yml`). To run directly as the user instead, add `user: "1000:1000"` with the same ids.
- __Kubernetes:__ the env ConfigMap (`docker/k8s/configmap-env.yaml.example`), or `runAsUser` / `runAsGroup` with the same ids.
- __NFS that maps every file to one owner__ (geohazardwatch: `977:988`): use that owner's ids, and set them in the launcher's environment, not the volume's `.env` — a root start may not be able to read a `0600` file another user owns. The instance `.env` is `0640` (owner read-write, group read, nothing for others): every start sets it so, [#2690](https://github.com/jwilleke/ngdpbase/issues/2690), so an operator in the service account's group can run `./server.sh update all` with no sudo. It is the one secret file with group access, and the only one the server widens (from `0600`); group write and any access for others are removed.

The image tests both ways in CI: as `977:988` with the versioning page provider and an instance `.env` holding secrets, once from root with `PUID`/`PGID` and once with `--user`, failing on any permission error; and it must refuse without `PUID`/`PGID`.

## Container deployments

`docker/docker-compose.yml` passes `NODE_ENV`, `PUID`, `PGID`, `FAST_STORAGE` (default `/app/data`; the legacy `INSTANCE_DATA_FOLDER` is accepted alone, with a deprecation warning), `INSTANCE_CONFIG_FILE`, and `EXTERNAL_PORT` through the `environment:` block, mounts `../data` at `/app/data`, and mounts `../required-pages` at `/app/required-pages`. Because `bootstrap-env.ts` runs regardless of launcher, a `.env` placed on the mounted data volume is picked up — which is the whole reason that module exists. The same holds for the session secret: a container started without `NGDPBASE_SESSION_SECRET` generates one into the volume's `.env`, so it survives restarts as long as the volume does. On an ephemeral volume it is regenerated each start and every user is signed out — the symptom in `docker/HEADLESS-DEPLOYMENT-NOTES.md` §8 — never an insecure one.

## The installation documents

The detail pages, each under one of the four implementation methods:

| Document | What it is for |
| --- | --- |
| [Implementation.md](../installation/Implementation.md) | The three ways an instance runs (direct install, container, Kubernetes), what each inherits from this repository, and where its environment, configuration and data live. Read it to know which method you are on |
| [startup-process.md](../installation/startup-process.md) | What happens, in order, from `server.sh` / `node dist/src/app.js` to serving requests |
| [installation-system.md](../installation/installation-system.md) | The first-run wizard and the headless install |
| [install-complete.md](../installation/install-complete.md) | The `.install-complete` marker file |
| [install-testing.md](../installation/install-testing.md) | A manual test script for the wizard. Historical: the E2E and the image smoke tests are the checks that run |
| [installation-testing-results.md](../installation/installation-testing-results.md) | A test report from 2025-12-06. Historical; not current guidance |

Deployment detail per platform: [docker/DOCKER.md](../../docker/DOCKER.md), [docs/platform/deployment/](../platform/deployment/) (direct install, Docker Compose, Kubernetes).

## Related

- [`SETUP.md`](../../SETUP.md) — first-time setup walkthrough
- [`docs/SEMVER.md`](../SEMVER.md) — release and version bumping
- `config/app-default-config.json` — every shipped key, with `_comment_*` entries explaining the non-obvious ones
- `.env.example` — annotated template
- [configuration-developer-guide.md](configuration-developer-guide.md)

## Known gaps

- [#1878](https://github.com/jwilleke/ngdpbase/issues/1878) — nothing warns when an instance still uses the shipped name, favicon or base URL.
- [#1889](https://github.com/jwilleke/ngdpbase/issues/1889) — an unset `$VAR` anywhere inside a map makes the whole key unreadable (it throws), so an add-on's `register()` config omits that whole key, with a warning; the other gaps are in [configuration-developer-guide.md](configuration-developer-guide.md#known-gaps).
- [#645](https://github.com/jwilleke/ngdpbase/issues/645)
- [#1906](https://github.com/jwilleke/ngdpbase/issues/1906) — while the engine is still starting, the maintenance page reads the site name from the configuration files and the environment, so a name written as a `$VAR` reference is not shown until the engine is up.
- [#1953](https://github.com/jwilleke/ngdpbase/issues/1953) — the required-setting refusals still come one per start, in boot order (`PUID`/`PGID`, then `NGDPBASE_SYSTEM_USER`, then the headless admin password), not as one list; SETUP.md's Required settings section is where an operator sees them all. The headless password can't join an earlier check because it applies only when the `admin` account is about to be created, which only the user store knows.
- [#1953](https://github.com/jwilleke/ngdpbase/issues/1953) — a headless install whose `ngdpbase.user.security.defaultpassword` is the bare `$NGDPBASE_ADMIN_PASSWORD`, with the variable unset, refuses with `ConfigurationManager.readEnvRef`'s generic "Config secret … unset" message, not with `REQUIRED_SETTINGS_HELP`: `createDefaultAdmin()` reads the password (`getBootstrapPassword()`) before `assertHeadlessBootstrapPassword` runs.
- [#1953](https://github.com/jwilleke/ngdpbase/issues/1953) — the bootstrap admin's identity record is still written after the account, and a failure there is only logged (`syncPersonOnCreate`). Since [#2015](https://github.com/jwilleke/ngdpbase/issues/2015) the `admin` role then cannot be given, so the account is taken back and the boot stops with that error; the next boot tries again. The log does not say the identity record store was the cause in the same line as the refusal.
- [#1892](https://github.com/jwilleke/ngdpbase/issues/1892) — a database key that is missing from a new `.env` is not caught at first boot: with no database file yet, the site creates a new unencrypted one. Only an existing encrypted file shows the key is missing.

## History

- [#1087](https://github.com/jwilleke/ngdpbase/issues/1087) — resolved: headless installs now genuinely refuse to create the admin on the shipped password
- [#1088](https://github.com/jwilleke/ngdpbase/issues/1088) — resolved in `3d8ef679`: `bootstrap-env` consolidated across every entry point
- [#1089](https://github.com/jwilleke/ngdpbase/issues/1089) — resolved in `a1c0d38c`: environment-owned keys declared and read-only in the admin UI
- [#1090](https://github.com/jwilleke/ngdpbase/issues/1090) — resolved in `a47f6932`: `ngdpbase.server.port` now binds the port
- [#1194](https://github.com/jwilleke/ngdpbase/issues/1194) — the session secret is guaranteed at boot: generated and backfilled into `<FAST_STORAGE>/.env` when absent, never the shipped literal
