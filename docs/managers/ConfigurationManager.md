---
name: ConfigurationManager
description: Loads and merges app-default-config.json + app-custom-config.json; the single source of truth for runtime config
dateModified: '2026-05-14'
category: managers
code: src/managers/ConfigurationManager.ts
---

# ConfigurationManager

__Module:__ `src/managers/ConfigurationManager.ts`
__Complete Guide:__ [ConfigurationManager-Complete-Guide.md](ConfigurationManager-Complete-Guide.md)

---

## Overview

ConfigurationManager provides JSPWiki-compatible configuration management with a two-tier merge system. Configuration is loaded from default settings and instance-specific overrides.

## Key Features

- __Two-Tier Configuration__ - Default (read-only) + custom overrides
- __Instance Data Separation__ - Config location controlled by `INSTANCE_DATA_FOLDER`
- __Configurable Config File__ - Config filename controlled by `INSTANCE_CONFIG_FILE`
- __Property Merging__ - Custom properties override defaults automatically
- __Environment Variables__ - Docker/Traefik/Kubernetes deployment support
- __Runtime Updates__ - Change configuration via admin interface
- __Convenience Methods__ - Type-safe getters for common settings
- __Backup/Restore__ - Full configuration backup support

## Configuration Merge Order

```text
1. config/app-default-config.json                              (in codebase - required, read-only)
2. INSTANCE_DATA_FOLDER/config/{INSTANCE_CONFIG_FILE}          (instance overrides - optional)
```

__Environment Variables:__

- `INSTANCE_DATA_FOLDER` - Base path for instance data (default: `./data`, Docker: `/app/data`)
- `INSTANCE_CONFIG_FILE` - Config filename to load (default: `app-custom-config.json`)

## Quick Example

```javascript
const configManager = engine.getManager('ConfigurationManager');

// Convenience methods
const appName = configManager.getApplicationName();
const port = configManager.getServerPort();
const baseURL = configManager.getBaseURL();

// Direct property access with default
const customSetting = configManager.getProperty('ngdpbase.myfeature.enabled', true);

// Set custom property (persisted to app-custom-config.json)
await configManager.setProperty('ngdpbase.application-name', 'My Wiki');
```

## Core Methods

| Method | Returns | Description |
| -------- | --------- | ------------- |
| `getProperty(key, default)` | `any` | Get property with optional default |
| `setProperty(key, value, ctx)` | `Promise<void>` | Set and persist a custom property, audited with `ctx`. What is in force afterwards is what a restart would merge: a list merged by `id` (the access policies) keeps the shipped and add-on entries beneath the site's; `undefined` takes the key out of the custom file (an empty list would replace every entry beneath it) ([#2126](https://github.com/jwilleke/ngdpbase/issues/2126)) |
| `getAllProperties()` | `Object` | Get all merged properties |
| `getCustomProperties()` | `Object` | Get only custom overrides |
| `getDefaultProperties()` | `Object` | Get default values |
| `resetToDefaults()` | `Promise<void>` | Clear all custom properties |

## Convenience Methods

| Method | Returns | Config Key |
| -------- | --------- | ------------ |
| `getApplicationName()` | `string` | `ngdpbase.application-name` |
| `getBaseURL()` | `string` | `ngdpbase.application.base-url` |
| `getFrontPage()` | `string` | `ngdpbase.front-page` |
| `getServerPort()` | `number` | `ngdpbase.server.port` |
| `getServerHost()` | `string` | `ngdpbase.server.host` |
| `getSessionSecret()` | `string` | `ngdpbase.session.secret` |
| `getSessionMaxAge()` | `number` | `ngdpbase.session.max-age` |

## Specialized Config Methods

| Method | Returns | Description |
| -------- | --------- | ------------- |
| `getManagerConfig(name)` | `Object` | Manager-specific settings |
| `getFeatureConfig(name)` | `Object` | Feature toggle and settings |
| `getLoggingConfig()` | `Object` | Logging configuration |
| `getSearchConfig()` | `Object` | Search configuration |
| `getAccessControlConfig()` | `Object` | ACL and business hours |
| `getAuditConfig()` | `Object` | Audit logging settings |
| `getRSSConfig()` | `Object` | RSS feed configuration (serves `/rss.xml` when `ngdpbase.seo.enabled` is on) |

## Configuration Files

| File | Location | Purpose | Edit? |
| --- | --- | --- | --- |
| `app-default-config.json` | `config/` (codebase) | Base defaults | No (read-only) |
| `app-custom-config.json` | `INSTANCE_DATA_FOLDER/config/` | Instance overrides | Yes |

### Writing a default value

`app-default-config.json` is read by an operator deciding what an instance does, so a default has to say what happens — not leave it to be inferred.

__An empty string means "no sensible default exists".__ It is correct for a credential, an address, or an optional override: `ngdpbase.mail.provider.smtp.pass`, `ngdpbase.auth.google-oidc.client-secret`, `ngdpbase.telemetry.otlp.endpoint`, `ngdpbase.chrome.left-menu-page`. There is no value ngdpbase could ship for an SMTP password, and empty reads correctly as *not configured*.

__An empty string is wrong for a key that selects behaviour from a fixed set.__ An enum with no value means the behaviour is decided somewhere the reader cannot see — a different code path, a profile, a fallback expression. Ship the actual default:

```json
"ngdpbase.audit.on-failure": "continue",     ← the effective policy, visible
"ngdpbase.audit.on-failure": "",             ← decided elsewhere; do not do this
```

This is not a style preference. An empty enum shipped a security control that silently did nothing: `getProperty(key, fallback)` returns the empty string rather than the fallback, because `""` is not `undefined`, so a default derived elsewhere was never reached and a deployment that meant to refuse to boot would not have ([#1118](https://github.com/jwilleke/ngdpbase/issues/1118)). The preset that supplied that default has since been removed ([#1144](https://github.com/jwilleke/ngdpbase/issues/1144)), which makes the rule stronger rather than moot: the shipped value is now the only value there is.

__Nothing supplies a value but the key itself.__ There is no preset layer: no key names a posture and defaults a set of others from it. `ngdpbase.security.profile` did exactly that and was removed ([#1144](https://github.com/jwilleke/ngdpbase/issues/1144)) — a preset that supplies values invisibly is a second source of truth for every key it touches, and telling which settings are explicit and which are implied by a label requires knowing the preset. `baseline`, `hardened` and `regulated` survive as __documented recommendations__ — prose and tables an operator reads and applies themselves — and never as configuration values. A configuration file whose effective values cannot be read off the page is one an operator will get wrong.

__Document a group with a `_comment_` key__ immediately above the keys it describes — `_comment_audit_on_failure` sits above `ngdpbase.audit.on-failure`. The prefix keeps it out of the namespace, and placement matters: a comment that drifts from its keys is worse than none, because it describes the wrong thing convincingly.

## Environment Variable Overrides

For Docker/Traefik/Kubernetes deployments:

| Variable | Purpose |
| --- | --- |
| `INSTANCE_DATA_FOLDER` | Base path for all instance data (default: `./data`) |
| `INSTANCE_CONFIG_FILE` | Config filename to load (default: `app-custom-config.json`) |
| `NGDPBASE_BASE_URL` | Overrides `ngdpbase.application.base-url` |
| `NGDPBASE_HOSTNAME` | Overrides `ngdpbase.hostname` |
| `NGDPBASE_HOST` | Overrides `ngdpbase.server.host` |
| `NGDPBASE_PORT` | Overrides `ngdpbase.server.port` |

## Env-var references in config values (#775, v3.38.0)

`getProperty()` resolves environment-variable references in string config values
at lookup time. Two forms — pick by use:

### `${VAR}` brace form (embedded, silent on missing) — for paths

Use inside a larger template string. The reference is resolved when the env var
is set; left literal when unset (the missing value surfaces at point-of-use,
typically with a clear filesystem error).

```json
"ngdpbase.session.storagedir":         "${FAST_STORAGE}/sessions",
"ngdpbase.page.provider.filesystem.storagedir": "${SLOW_STORAGE}/pages"
```

This is the existing form used throughout `app-default-config.json` for storage
path templates. Multiple refs per string and embedded use are both supported.

### `$VAR` bare-whole-value form (strict, throws on missing) — for secrets

The ENTIRE config value is a single env-var reference. __Throws__ at lookup time
when the var is unset — loud failure beats silent misconfiguration for credentials.

```dotenv
# .env
NASA_FIRMS_KEY=xxxxxxxx
SMTP_PASSWORD=yyyyyyyy
```

```json
// app-custom-config.json
"ngdpbase.feedManager.sources.nasa-firms.apiKey": "$NASA_FIRMS_KEY",
"ngdpbase.email.smtp.password":                   "$SMTP_PASSWORD"
```

Bare-form variable names must match the POSIX-shell convention:
uppercase letters / digits / underscores, not starting with a digit (`^\$[A-Z_][A-Z0-9_]*$`).

### `$$literal` escape hatch

For the rare value that genuinely starts with `$`:

```json
"some.key": "$$abc"   // resolves to "$abc"
```

### Log-safety: `getMaskedProperty()`

When logging config values (admin endpoints, startup banners), use
`getMaskedProperty(key, default?)` to surface `"***"` for any bare-form secret
reference. Plain literals and brace-form path templates resolve unmasked
(they're not secrets).

```typescript
logger.info(`API key configured: ${cm.getMaskedProperty('feeds.nasa.apiKey')}`);
// → "API key configured: ***"
```

### k8s / production interplay (touches #655)

Env-var refs compose cleanly with k8s `Secret` + `ConfigMap`:

```yaml
env:
  - name: NASA_FIRMS_KEY
    valueFrom:
      secretKeyRef:
        name: ngdpbase-feed-secrets
        key: nasa-firms-key
```

No code change between local-dev `.env` and prod k8s Secret — same `$VAR` syntax in config.

## Admin Interface

Access `/admin/configuration` with admin privileges to:

- View all active configuration
- Edit custom overrides
- Reset properties to defaults
- Add new custom properties

## Testing

```bash
# Test configuration values
node scripts/configurationmanage-get-config.js ngdpbase.notifications.dir
node scripts/configurationmanage-get-config.js ngdpbase.notifications --prefix --pretty
```

## Related Managers

- [BaseManager](BaseManager.md) - Base manager class
- All managers depend on ConfigurationManager for settings

## Developer Documentation

For complete property reference, admin interface details, and troubleshooting:

- [ConfigurationManager-Complete-Guide.md](ConfigurationManager-Complete-Guide.md)

## Removed vault keys in the custom config (#2246)

At start, after the merge, every `ngdpbase.stores.<kind>.owner` and `ngdpbase.stores.<kind>.encrypt` key in the custom config gets one warning in the log. It says the key is no longer read and names what decides the vault now: `ngdpbase.system-category.<entry>.encrypt` (with its current value), or the entry's `owner`, where `<entry>` is the system-category that declares the kind's vault (`general` for the `default` vault). A kind no system-category declares is said so. ConfigurationManager also marks itself needs-attention (`markNeedsAttention`, shown on the admin dashboard) with one reason naming every key. Nothing is changed, carried over or removed. The detection is `legacyStoreKeys` in `src/utils/legacyStoreKeys.ts`; the keys and why are in [system-category.md](../system-category.md#related-settings-that-are-not-per-system-category).

## Configured add-ons must exist (#672)

At start, an `ngdpbase.addons.<id>.enabled = true` key with no matching add-on refuses the start. An add-on is known when it is a directory under an `addons-path` entry, or a slug named in `ngdpbase.addons.install`. A retired `node_modules:` entry is ignored here ([#2102](https://github.com/jwilleke/ngdpbase/issues/2102)); AddonsManager logs the warning.
