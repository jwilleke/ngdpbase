# ConfigurationManager Complete Guide

__Module:__ `src/managers/ConfigurationManager.ts`
__Quick Reference:__ [ConfigurationManager.md](ConfigurationManager.md)

---

## Overview

The ConfigurationManager provides JSPWiki-compatible configuration management for ngdpbase. It implements a two-tier configuration system with default values and instance-specific overrides.

## Architecture

The ConfigurationManager follows JSPWiki's configuration patterns with Docker/Kubernetes support:

- __Default Configuration__: `config/app-default-config.json` contains all default settings (read-only, in codebase)
- __Custom Overrides__: `INSTANCE_DATA_FOLDER/config/{INSTANCE_CONFIG_FILE}` contains instance customizations
- __Instance Separation__: `INSTANCE_DATA_FOLDER` env var controls where instance data is stored
- __Configurable Filename__: `INSTANCE_CONFIG_FILE` env var controls which config file to load
- __Property Merging__: Custom config overrides defaults
- __Runtime Access__: Provides getter methods for commonly used configuration values
- __Admin Interface__: Web-based configuration management with validation

## Configuration Files

### File Locations

```text
config/                                    # In codebase (read-only)
└── app-default-config.json               # Base defaults (required)

INSTANCE_DATA_FOLDER/config/               # Instance-specific (default: ./data/config/)
└── {INSTANCE_CONFIG_FILE}                # Custom overrides (default: app-custom-config.json)
                                          # Written from install-form data; no template (#642)
```

__Environment Variables:__

| Variable | Default | Description |
| --- | --- | --- |
| `INSTANCE_DATA_FOLDER` | `./data` | Base path for all instance data |
| `INSTANCE_CONFIG_FILE` | `app-custom-config.json` | Config filename to load |

__Deployment examples:__

- __Local development__: `INSTANCE_DATA_FOLDER=./data`
- __Docker__: `INSTANCE_DATA_FOLDER=/app/data`
- __Kubernetes__: `INSTANCE_DATA_FOLDER=/app/data` (mounted PVC)

### config/app-default-config.json

Contains all default configuration properties. This file should not be modified directly.

__Key sections:__

```json
{
  "ngdpbase.application-name": "ngdpbase",
  "ngdpbase.version": "1.3.2",
  "ngdpbase.application.base-url": "http://localhost:3000",
  "ngdpbase.server.port": 3000,
  "ngdpbase.server.host": "localhost",
  "ngdpbase.session.secret": "ngdpbase-session-secret-change-in-production",
  "ngdpbase.session.max-age": 2592000000,
  "ngdpbase.front-page": "Welcome",
  "ngdpbase.pageProvider": "FileSystemProvider",
  "ngdpbase.searchProvider": "LuceneSearchProvider"
}
```

### INSTANCE_DATA_FOLDER/config/app-custom-config.json

Contains custom overrides for default properties. Created by installation wizard or manually.

__Example:__

```json
{
  "_comment": "This file overrides values from app-default-config.json",
  "ngdpbase.application-name": "My Custom Wiki",
  "ngdpbase.application.base-url": "https://wiki.mycompany.com",
  "ngdpbase.server.port": 8080,
  "ngdpbase.front-page": "CustomHomePage"
}
```

## How to Test ConfigurationManager

You can test `src/managers/ConfigurationManager.ts` with the test script:

```bash
node scripts/configurationmanage-get-config.js <key> [--prefix] [--pretty]
```

Examples:

```bash
node scripts/configurationmanage-get-config.js ngdpbase.notifications.dir
node scripts/configurationmanage-get-config.js ngdpbase.notifications --prefix --pretty
```

## Property Naming Convention

All properties follow JSPWiki's naming convention:

- __Namespace prefix__: `ngdpbase.` or `log4j.`
- __Hierarchical structure__: Use dots to separate levels
- __Descriptive names__: Clear, self-documenting property names

__Examples:__

- `ngdpbase.server.port` - Server configuration
- `ngdpbase.session.max-age` - Session settings
- `ngdpbase.rss.generate` - RSS feed settings
- `ngdpbase.translatorReader.allowHTML` - Content processing

## API Reference

### ConfigurationManager Class

#### Core Methods

##### `initialize()`

Initializes the ConfigurationManager by loading and merging configuration files.

##### `getProperty(key, defaultValue = null)`

Gets a configuration property value with optional default. String values may carry __env-var references__ that are resolved at lookup time — see [#775 in `ConfigurationManager.md`](ConfigurationManager.md#env-var-references-in-config-values-775-v3380) for the two-form spec (`${VAR}` embedded paths vs `$VAR` whole-value secrets).

__Parameters:__

- `key` (string): Property key (e.g., 'ngdpbase.application-name')
- `defaultValue` (any): Default value if property not found

__Returns:__ any — Property value (with env-refs resolved) or default.

__Throws:__ when a bare-form `$VAR` config value references an unset env var — loud failure is preferred for secrets.

##### `getMaskedProperty(key, defaultValue = null)`

Like `getProperty()` but returns `"***"` for any value sourced from a bare-form `$VAR` env-var reference. Use on any log path that prints config values (boot banners, admin endpoints, debug dumps) so secrets never land in the logs. Plain literals and brace-form `${VAR}` path templates resolve unmasked. Added by [#775](https://github.com/jwilleke/ngdpbase/issues/775) in v3.38.0.

##### `setProperty(key, value)`

Sets a custom configuration property (saves to `INSTANCE_DATA_FOLDER/config/app-custom-config.json`).

__Parameters:__

- `key` (string): Property key
- `value` (any): Property value

##### `getAllProperties()`

Gets merged configuration properties (defaults + environment + custom overrides).

__Returns:__ object - Complete merged configuration

##### `getInstanceDataFolder()`

Gets the resolved path to the instance data folder.

__Returns:__ string - Absolute path to instance data folder

```javascript
const dataFolder = configManager.getInstanceDataFolder();
// Returns '/app/data' in Docker, or resolved './data' locally
```

##### `resolveDataPath(relativePath)`

Resolves a path relative to the instance data folder.

__Parameters:__

- `relativePath` (string): Path relative to instance data folder (e.g., './pages')

__Returns:__ string - Absolute path

```javascript
const pagesDir = configManager.resolveDataPath('./pages');
// Returns '/app/data/pages' in Docker
```

##### `getDefaultProperties()`

Gets default properties from app-default-config.json.

__Returns:__ object - Default configuration properties

##### `getCustomProperties()`

Gets custom override properties from app-custom-config.json.

__Returns:__ object - Custom configuration overrides

#### Convenience Methods

##### Application Settings

```javascript
getApplicationName()    // ngdpbase.application-name
getBaseURL()           // ngdpbase.application.base-url
getFrontPage()         // ngdpbase.front-page
getEncoding()          // ngdpbase.encoding
```

##### Server Settings

```javascript
getServerPort()        // ngdpbase.server.port (as number)
getServerHost()        // ngdpbase.server.host
```

##### Session Settings

```javascript
getSessionSecret()     // ngdpbase.session.secret
getSessionMaxAge()     // ngdpbase.session.max-age (as number)
getSessionSecure()     // ngdpbase.session.secure (as boolean)
getSessionHttpOnly()   // ngdpbase.session.http-only (as boolean)
```

##### RSS Settings

```javascript
getRSSConfig()         // Complete RSS configuration object
```

`getRSSConfig()` feeds the site RSS feed ([#2995](https://github.com/jwilleke/ngdpbase/issues/2995)). The feed is built on request, not written to disk, and sits beside `/sitemap.xml`: it is served only when both `ngdpbase.seo.enabled` and `ngdpbase.rss.generate` are `true`, and 404s otherwise.

| Key | Effect |
| --- | --- |
| `ngdpbase.rss.generate` | `false` makes the feed 404. |
| `ngdpbase.rss.file-name` | URL path of the feed at the site root (default `/rss.xml`). One plain file name; anything else falls back to `rss.xml`. Read at startup. |
| `ngdpbase.rss.interval` | Seconds the rendered XML is kept in memory before it is rebuilt. `0` rebuilds on every request. |
| `ngdpbase.rss.channel-title`, `ngdpbase.rss.channel-description` | The channel's title and description. |

The feed lists the 20 newest pages by last-modified time as RSS 2.0 items with title, link and date, no body text. It picks pages with the same checks as the sitemap: private, audience-restricted and pushed-page categories are left out, a page whose frontmatter cannot be read is left out, and nothing is listed unless anonymous visitors may read pages under the site's policies. The feed does not add the `<link rel="alternate">` discovery tag to page heads yet.

### /llms.txt

`GET /llms.txt` ([#2992](https://github.com/jwilleke/ngdpbase/issues/2992)) is a Markdown index of the public pages for AI assistants and search tools. It has no setting of its own: it is served as `text/markdown; charset=utf-8` when `ngdpbase.seo.enabled` is `true` and 404s otherwise, like `/sitemap.xml`.

The file holds the site name (`ngdpbase.application-name`), a one-line description, one `[title](url)` link per public page with an absolute URL from `ngdpbase.application.base-url`, and, when the base URL is a public address (not the `http://localhost:3000` default), links to `/sitemap.xml` and, when `ngdpbase.rss.generate` is `true`, the RSS feed. Pages are chosen by the same code as the sitemap and the feed, so every rule above holds here too: private, audience-restricted and pushed-page categories are left out, a page whose frontmatter cannot be read is left out, and nothing is listed unless anonymous visitors may read pages under the site's policies. Titles are escaped so a bracket or newline in a page title cannot end the link or start a new line. The response sets no cookie. Pages are not served as bare Markdown.

## Configuration Categories

### Application Configuration

__Core application settings:__

```json
{
  "ngdpbase.application-name": "ngdpbase",
  "ngdpbase.version": "1.3.2",
  "ngdpbase.application.base-url": "http://localhost:3000",
  "ngdpbase.encoding": "UTF-8",
  "ngdpbase.front-page": "Welcome",
  "ngdpbase.templateDir": "default"
}
```

### Server Configuration

__Server and network settings:__

```json
{
  "ngdpbase.server.port": 3000,
  "ngdpbase.server.host": "localhost",
  "ngdpbase.session.secret": "ngdpbase-session-secret-change-in-production",
  "ngdpbase.session.max-age": 2592000000,
  "ngdpbase.session.anonymous-max-age": 86400000,
  "ngdpbase.session.secure": false,
  "ngdpbase.session.http-only": true
}
```

### Provider Configuration

__Data and service providers:__

```json
{
  "ngdpbase.pageProvider": "FileSystemProvider",
  "ngdpbase.attachment.provider": "BasicAttachmentProvider",
  "ngdpbase.searchProvider": "LuceneSearchProvider",
  "ngdpbase.diff-provider": "TraditionalDiffProvider",
  "ngdpbase.userdatabase": "JSONUserDatabase",
  "ngdpbase.groupdatabase": "JSONGroupDatabase"
}
```

### Feature Configuration

__Feature toggles and settings:__

```json
{
  "ngdpbase.rss.generate": true,
  "ngdpbase.rss.file-name": "rss.xml",
  "ngdpbase.rss.interval": 3600,
  "ngdpbase.translatorReader.allowHTML": false,
  "ngdpbase.plugin.searchresult.showScore": true,
  "ngdpbase.plugin.versioning.use": true
}
```

## Admin Interface

### Configuration Management Dashboard

Access at `/admin/configuration` with admin privileges.

__Features:__

#### Current Configuration Tab

- View all active configuration (merged defaults + custom)
- See source of each property (Default or Custom)
- Real-time configuration state

#### Custom Overrides Tab

- Edit existing custom properties
- Remove custom overrides
- Reset individual properties to defaults
- Bulk reset all properties

#### Default Values Tab

- Browse all default configuration values
- Read-only view of app-default-config.json
- Reference for available properties

#### Add Property Tab

- Add new custom configuration properties
- Property name validation
- Supports ngdpbase.*and log4j.* prefixes

### Property Validation

The admin interface validates:

- __Property names__ must start with `ngdpbase.` or `log4j.`
- __Property values__ are properly formatted
- __Duplicate properties__ are handled correctly

## Integration Examples

### Using Configuration in Managers

```javascript
class MyManager extends BaseManager {
  async initialize() {
    const configManager = this.engine.getManager('ConfigurationManager');

    // Use convenience methods
    const appName = configManager.getApplicationName();
    const port = configManager.getServerPort();

    // Use direct property access
    const customSetting = configManager.getProperty('ngdpbase.mymanager.enabled', true);
  }
}
```

### Runtime Configuration Updates

```javascript
// Update server configuration
const configManager = engine.getManager('ConfigurationManager');
await configManager.setProperty('ngdpbase.server.port', 8080);

// Configuration is automatically saved to INSTANCE_DATA_FOLDER/config/app-custom-config.json
```

### Application Startup

```javascript
// app.js integration
async function initializeWikiEngine() {
  const engine = new WikiEngine();
  await engine.initialize();

  // Get configured values
  const configManager = engine.getManager('ConfigurationManager');
  const port = configManager.getServerPort();
  const baseURL = configManager.getBaseURL();

  console.log(`🔧 Using configured port: ${port}`);
  console.log(`🔧 Using configured baseURL: ${baseURL}`);
}
```

## Deployment Configuration

### Development

File: `./data/config/app-custom-config.json`

```json
{
  "ngdpbase.server.port": 3000,
  "ngdpbase.application.base-url": "http://localhost:3000",
  "ngdpbase.session.secure": false
}
```

### Production

File: `INSTANCE_DATA_FOLDER/config/app-custom-config.json`

```json
{
  "ngdpbase.server.port": 80,
  "ngdpbase.application.base-url": "https://wiki.mycompany.com",
  "ngdpbase.session.secure": true,
  "ngdpbase.session.secret": "production-secret-key-change-this"
}
```

### Using Different Config Files

Use `INSTANCE_CONFIG_FILE` to load a different config file:

```bash
# Load staging config
INSTANCE_CONFIG_FILE=app-staging-config.json node app.js

# Load test config
INSTANCE_CONFIG_FILE=app-test-config.json npm test
```

### Docker/Kubernetes Deployments

For containerized deployments, configuration can be provided via:

- __Environment variables__: `NGDPBASE_BASE_URL`, `NGDPBASE_PORT`, etc.
- __Volume mount__: Mount config file to `INSTANCE_DATA_FOLDER/config/`
- __ConfigMap (K8s)__: Mount ConfigMap as config file
- __Installation wizard__: Complete wizard on first access (writes to PVC)

```yaml
# Kubernetes example
env:
  - name: INSTANCE_DATA_FOLDER
    value: "/app/data"
  - name: INSTANCE_CONFIG_FILE
    value: "app-custom-config.json"
volumeMounts:
  - name: ngdpbase-data
    mountPath: /app/data
```

## Property Migration

When adding new configuration properties:

1. __Add to app-default-config.json__ with sensible defaults
2. __Update ConfigurationManager__ with getter method if commonly used
3. __Document the property__ in this documentation
4. __Update admin interface__ if UI changes needed

## Security Considerations

### Session Security

__Important session-related properties:__

```json
{
  "ngdpbase.session.secret": "change-in-production",
  "ngdpbase.session.secure": true,    // HTTPS only
  "ngdpbase.session.http-only": true,  // No JavaScript access
  "ngdpbase.session.max-age": 86400000, // 24 hours from sign-in
  "ngdpbase.session.anonymous-max-age": 3600000 // signed-out visits: 1 hour (never longer than max-age)
}
```

### Access Control

- Configuration management requires admin privileges
- Property validation prevents unauthorized settings
- Sensitive properties should be documented as security-critical

## Performance

### Configuration Loading

- Configuration loaded once at startup
- Changes require restart (except via admin interface)
- Merged configuration cached in memory
- File I/O only on property changes

### Property Access

- Getter methods are fast (direct object access)
- No database queries or network calls
- Type conversion handled automatically

## JSPWiki Compatibility

The ConfigurationManager maintains compatibility with JSPWiki patterns:

| Feature | JSPWiki | ngdpbase |
| --------- | --------- | ---------- |
| Property Format | `jspwiki.property` | `ngdpbase.property` |
| Two-tier Config | Yes | Yes ✓ |
| Property Merging | Yes | Yes ✓ |
| Admin Interface | Basic | Enhanced ✓ |
| Runtime Updates | Limited | Full ✓ |

## Troubleshooting

### Common Issues

__Configuration not loading:__

- Check JSON syntax in configuration files
- Verify file permissions
- Review startup logs for errors

__Properties not taking effect:__

- Restart server after manual file changes
- Use admin interface for immediate updates
- Check property name spelling

__Admin interface errors:__

- Verify admin privileges
- Check CSRF token issues
- Review property validation rules

### Debug Information

```javascript
const configManager = engine.getManager('ConfigurationManager');

// Check property sources
const allProps = configManager.getAllProperties();
const customProps = configManager.getCustomProperties();
const defaultProps = configManager.getDefaultProperties();

console.log('Custom overrides:', Object.keys(customProps));
console.log('Total properties:', Object.keys(allProps).length);
```

## Best Practices

### Property Naming

- Use descriptive, hierarchical names
- Follow `ngdpbase.category.subcategory.property` pattern
- Avoid abbreviations in property names

### Default Values

- Always provide sensible defaults
- Document expected property types
- Use consistent value formats

### Custom Overrides

- Only override what's necessary
- Document custom configurations
- For Docker/K8s: use ConfigMap or volume mounts for `app-custom-config.json`
- For local dev: `INSTANCE_DATA_FOLDER/config/app-custom-config.json` (default: `./data/config/`)

### Security

- Change default secrets in production
- Use environment-appropriate security settings
- Regularly audit configuration for sensitive data
