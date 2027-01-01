---
name: AuditManager
description: "Audit trail logging: security events, access decisions, policy evaluations, with pluggable Audit*Provider backends"
dateModified: '2026-10-26'
category: managers
code: src/managers/AuditManager.ts
---

# AuditManager

## Overview

The `AuditManager` is responsible for audit trail logging and compliance monitoring in ngdpbase. It provides a centralized system for tracking security events, access decisions, policy evaluations, and user actions. The AuditManager uses a __provider pattern__ to support multiple audit storage backends, making it flexible for different deployment scenarios from single-instance development to enterprise cloud deployments.

What auditing actually implements — the hash chain, the event registry, durability for `refuse` events, the off-box witness, and how to verify a log — is inventoried in [Audit posture](../guides/audit-developer-guide.md). This page is the manager API. How to declare and emit an event — and that every emitter goes through `recordAuditEvent`, never `logAuditEvent` directly — is the [audit developer guide](../guides/audit-developer-guide.md).

__Key Features:__

- __Pluggable Storage Backends:__ File-based, database, cloud logging services
- __Comprehensive Event Tracking:__ Security events, access decisions, policy evaluations
- __Search and Export:__ Query audit logs with filters, export to JSON/CSV
- __Retention Management:__ Automatic cleanup based on retention policies
- __Health Monitoring:__ Provider health checks with automatic failover
- __Severity Levels:__ Low, medium, high, critical event classification
- __Compliance Ready:__ Structured logging suitable for SOC2, GDPR, HIPAA

## Architecture

```text
┌─────────────────────────────────────────────────────────────┐
│                        AuditManager                         │
│  ┌──────────────────────────────────────────────────────┐  │
│  │  Public API                                          │  │
│  │  - logAuditEvent()                                   │  │
│  │  - searchAuditLogs()                                 │  │
│  │  - getAuditStats()                                   │  │
│  │  - exportAuditLogs()                                 │  │
│  └──────────────────────────────────────────────────────┘  │
│                           │                                 │
│                           ▼                                 │
│  ┌──────────────────────────────────────────────────────┐  │
│  │  Provider Management                                 │  │
│  │  - Provider Loading & Normalization                  │  │
│  │  - Health Check & Failover                          │  │
│  │  - Configuration Integration                         │  │
│  └──────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
                             │
         ┌───────────────────┼───────────────────┐
         ▼                   ▼                   ▼
┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐
│ FileAuditProvider│ │DatabaseAuditProv│ │CloudAuditProvider│
│                  │ │                  │ │                  │
│ - JSON Lines     │ │ - PostgreSQL     │ │ - CloudWatch     │
│ - Local Files    │ │ - MySQL          │ │ - Azure Monitor  │
│ - Log Rotation   │ │ - MongoDB        │ │ - GCP Logging    │
└──────────────────┘ └──────────────────┘ └──────────────────┘
         │                   │                   │
         ▼                   ▼                   ▼
┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐
│  Local Disk      │ │    Database      │ │  Cloud Service   │
└──────────────────┘ └──────────────────┘ └──────────────────┘
```

### Provider Pattern

The AuditManager implements a provider pattern that separates the audit management logic from the storage implementation:

1. __BaseAuditProvider:__ Abstract interface defining the contract for all audit providers
2. __Concrete Providers:__ Implementations for specific storage backends
3. __Provider Discovery:__ Dynamic loading based on configuration
4. __Health Monitoring:__ Automatic failover to NullAuditProvider if primary provider fails
5. __Consistent API:__ All providers implement the same interface

## Configuration

### Core Audit Settings

All configuration keys use __lowercase__ format per Issue #102 refactoring.

```json
{
  "_comment_audit_storage": "Audit trail storage configuration (ALL LOWERCASE)",
  "ngdpbase.audit.enabled": true,
  "ngdpbase.audit.provider.default": "fileauditprovider",
  "ngdpbase.audit.provider": "fileauditprovider",
  "ngdpbase.audit.loglevel": "info",
  "ngdpbase.audit.maxqueuesize": 1000,
  "ngdpbase.audit.flushinterval": 30000,
  "ngdpbase.audit.retentiondays": 90
}
```

### Configuration Reference

| Configuration Key |Type |Default |Description |
| ------------------ | ------ | --------- |
| `ngdpbase.audit.enabled` |boolean |`true` |Enable/disable audit logging |
| `ngdpbase.audit.provider.default` |string |`"fileauditprovider"` |Fallback provider if primary fails |
| `ngdpbase.audit.provider` |string |`"fileauditprovider"` |Active audit provider |
| `ngdpbase.audit.loglevel` |string |`"info"` |Minimum log level (debug, info, warn, error) |
| `ngdpbase.audit.maxqueuesize` |number |`1000` |Maximum events in memory before flush |
| `ngdpbase.audit.flushinterval` |number |`30000` |Flush interval in milliseconds |
| `ngdpbase.audit.retentiondays` |number |`90` |Days to retain audit logs |

### Provider-Specific Configuration

#### FileAuditProvider

```json
{
  "ngdpbase.audit.provider.file.logdirectory": "./logs",
  "ngdpbase.audit.provider.file.auditfilename": "audit.log",
  "ngdpbase.audit.provider.file.archivefilename": "audit-archive.log",
  "ngdpbase.audit.provider.file.maxfilesize": "10MB",
  "ngdpbase.audit.provider.file.maxfiles": 10
}
```

| Configuration Key |Type |Default |Description |
| ---- | ----- | ----- | ----- | -----
| `ngdpbase.audit.provider.file.logdirectory` |string |`"./logs"` |Directory for audit log files |
| `ngdpbase.audit.provider.file.auditfilename` |string |`"audit.log"` |Main audit log filename |
| `ngdpbase.audit.provider.file.archivefilename` |string |`"audit-archive.log"` |Archive log filename |
| `ngdpbase.audit.provider.file.maxfilesize` |string |`"10MB"` |Maximum file size before rotation |
| `ngdpbase.audit.provider.file.maxfiles` |number |`10` |Maximum archived files to keep |

#### DatabaseAuditProvider

```json
{
  "ngdpbase.database.provider": "sqlite",
  "ngdpbase.audit.provider": "databaseauditprovider",
  "ngdpbase.audit.provider.database.max-results": 10000
}
```

The audit log in the application database ([#1537](https://github.com/jwilleke/ngdpbase/issues/1537)), on `DatabaseManager`'s one connection, so it needs `ngdpbase.database.provider` `sqlite` and is encrypted when the database is (`NGDPBASE_DATABASE_KEY`). It shares `ngdpbase.audit.flushinterval`, `maxqueuesize` and `retentiondays` with the file provider. `max-results` is the largest page a search or the entries about one user returns, and the most rows an export holds. There is no connection string, table name or pool: the database is `DatabaseManager`'s. What it guarantees and how retention keeps the chain verifiable is in [audit developer guide — The database provider](../guides/audit-developer-guide.md#the-database-provider).

#### CloudAuditProvider (Future)

```json
{
  "ngdpbase.audit.provider.cloud.service": "cloudwatch",
  "ngdpbase.audit.provider.cloud.region": "us-east-1",
  "ngdpbase.audit.provider.cloud.loggroup": "/ngdpbase/audit",
  "ngdpbase.audit.provider.cloud.logstream": "audit-events"
}
```

## Provider System

### Available Providers

| Provider | Status | Use Case | Features |
| ----- | ----- | ----- | ----- |
| __FileAuditProvider__ | ✅ Production | Single-instance, development | Local files, rotation, search |
| __NullAuditProvider__ | ✅ Production | Disabled auditing, testing | No-op operations |
| __DatabaseAuditProvider__ | ✅ Production | A site with an application database; indexed queries, the entries about one user | SQLite (SQLCipher when keyed), hash chain, checkpoint retention, witness |
| __CloudAuditProvider__ | 🚧 Planned | Cloud deployments | CloudWatch, Azure, GCP |

### Provider Selection Logic

```javascript
// 1. Check if auditing is enabled
const auditEnabled = config.get('ngdpbase.audit.enabled', true);
if (!auditEnabled) {
  // Use NullAuditProvider
  return;
}

// 2. Get provider from config with fallback
const defaultProvider = config.get('ngdpbase.audit.provider.default', 'fileauditprovider');
const providerName = config.get('ngdpbase.audit.provider', defaultProvider);

// 3. Normalize provider name (lowercase -> PascalCase)
const providerClass = normalizeProviderName(providerName);
// 'fileauditprovider' -> 'FileAuditProvider'

// 4. Load and initialize provider
const provider = require(`./providers/${providerClass}`);
await provider.initialize();

// 5. Health check with failover
if (!await provider.isHealthy()) {
  logger.warn('Primary provider unhealthy, falling back to NullAuditProvider');
  // Fallback to NullAuditProvider
}
```

### Creating a Custom Provider

To create a custom audit provider:

1. __Extend BaseAuditProvider:__

```javascript
const BaseAuditProvider = require('./BaseAuditProvider');

class CustomAuditProvider extends BaseAuditProvider {
  constructor(engine) {
    super(engine);
    this.client = null;
  }

  async initialize() {
    // Load configuration
    const configManager = this.engine.getManager('ConfigurationManager');
    const customConfig = configManager.getProperty('ngdpbase.audit.provider.custom.endpoint');

    // Initialize your storage backend
    this.client = new CustomClient(customConfig);
    await this.client.connect();

    this.initialized = true;
  }

  getProviderInfo() {
    return {
      name: 'CustomAuditProvider',
      version: '1.0.0',
      description: 'Custom audit provider',
      features: ['search', 'export', 'retention']
    };
  }

  async logAuditEvent(auditEvent) {
    // Implement event logging
    const eventId = await this.client.store(auditEvent);
    return eventId;
  }

  async searchAuditLogs(filters = {}, options = {}) {
    // Implement search with filters
    const results = await this.client.query(filters, options);
    return {
      results: results.events,
      total: results.count,
      limit: options.limit ||  100,
      offset: options.offset ||  0,
      hasMore: results.hasMore
    };
  }

  async getAuditStats(filters = {}) {
    // Implement statistics aggregation
    return await this.client.stats(filters);
  }

  async exportAuditLogs(filters = {}, format = 'json') {
    // Implement export functionality
    const logs = await this.searchAuditLogs(filters, { limit: 10000 });
    if (format === 'csv') {
      return this.convertToCSV(logs.results);
    }
    return JSON.stringify(logs.results, null, 2);
  }

  async flush() {
    // Implement batch flush if needed
  }

  async cleanup() {
    // Implement retention cleanup
  }

  async isHealthy() {
    try {
      await this.client.ping();
      return true;
    } catch (error) {
      return false;
    }
  }

  async close() {
    if (this.client) {
      await this.client.disconnect();
    }
    this.initialized = false;
  }
}

module.exports = CustomAuditProvider;
```

#### Add Configuration

```json
{
  "ngdpbase.audit.provider": "customauditprovider",
  "ngdpbase.audit.provider.custom.endpoint": "https://audit.example.com",
  "ngdpbase.audit.provider.custom.apikey": "your-api-key"
}
```

#### Register Provider

Place your provider file in `src/providers/CustomAuditProvider.js`. The AuditManager will automatically discover and load it based on the configuration.

## Usage Examples

### Basic Audit Logging

Every emitter records through `recordAuditEvent(sink, event, onError)`, with `AuditManager` as the sink. It honours the event's `enabled` switch and its `on-failure` rule and returns the outcome; calling `logAuditEvent` directly skips all three. The "who" comes from the caller's context through `actorOf(ctx)`, never `user: ctx.username`.

```typescript
import { recordAuditEvent } from '../utils/auditEvents.js';
import { AUDIT_EVENT } from '../utils/auditEventNames.js';
import { actorOf } from '../context/ActorContext.js';

const sink = engine.getManager('AuditManager');
const who = actorOf(ctx);

// A `refuse` event: record first, then act. A failed record throws, and the
// caller lets it propagate so the action does not happen unrecorded.
await recordAuditEvent(sink, {
  eventType: AUDIT_EVENT.PAGE_DELETE,
  ...who,
  action: 'delete',
  resource: pageUuid,
  resourceType: 'page',
  result: 'success',
  severity: 'high',
  metadata: { ...who.metadata, pageUuid }
});
```

The page, attachment and token events have builders in `src/utils/auditEvents.ts` (`buildPageMutationAuditEvent`, `buildAttachmentAuditEvent`, `buildTokenAuditEvent`), which take `viaToken` and `viaProxy` from the context. Refusals at a page or media door are recorded by `PolicyInformationPoint` as `authorization-deny`; an emitter never records them itself ([Who records what](../guides/audit-developer-guide.md#who-records-what)).

### Searching Audit Logs

```javascript
// Search by user
const userLogs = await auditManager.searchAuditLogs({
  user: 'john.doe',
  limit: 50,
  sortOrder: 'desc'
});

console.log(`Found ${userLogs.total} events for user john.doe`);
console.log('Recent events:', userLogs.results);

// Search by event type
const authFailures = await auditManager.searchAuditLogs({
  eventType: 'authentication-failed',
  severity: 'high',
  startDate: '2025-01-01',
  endDate: '2025-01-31'
});

// Search what a proxy did while acting for others (#1762): `user` is the
// user represented, `actor` the user who acted
const byProxy = await auditManager.searchAuditLogs({ actor: 'jim' });

// Search denied access attempts
const deniedAccess = await auditManager.searchAuditLogs({
  result: 'deny',
  resource: '/view/PrivatePage',
  limit: 100
});

// Complex search with multiple filters
const complexSearch = await auditManager.searchAuditLogs({
  eventType: 'page-edit',
  result: 'allow',
  severity: 'medium',
  startDate: '2025-01-01',
  limit: 200,
  offset: 0,
  sortBy: 'timestamp',
  sortOrder: 'desc'
});
```

### Getting Statistics

```javascript
// Get overall statistics
const stats = await auditManager.getAuditStats();

console.log('Total Events:', stats.totalEvents);
console.log('Events by Type:', stats.eventsByType);
console.log('Events by Result:', stats.eventsByResult);
console.log('Events by Severity:', stats.eventsBySeverity);
console.log('Security Incidents:', stats.securityIncidents);

// Get filtered statistics
const userStats = await auditManager.getAuditStats({
  user: 'john.doe',
  startDate: '2025-01-01'
});

// Get security statistics
const securityStats = await auditManager.getAuditStats({
  severity: 'high',
  result: 'deny'
});
```

### Exporting Audit Logs

```javascript
// Export to JSON
const jsonExport = await auditManager.exportAuditLogs({
  startDate: '2025-01-01',
  endDate: '2025-01-31'
}, 'json');

await fs.writeFile('./exports/audit-january.json', jsonExport);

// Export to CSV
const csvExport = await auditManager.exportAuditLogs({
  eventType: 'page-edit',
  result: 'allow'
}, 'csv');

await fs.writeFile('./exports/page-edits.csv', csvExport);

// Export security incidents
const securityExport = await auditManager.exportAuditLogs({
  severity: ['high', 'critical'],
  startDate: '2025-01-01'
}, 'json');
```

### Provider Information

```javascript
// Get current provider info
const providerInfo = auditManager.getProviderInfo();

console.log('Provider:', providerInfo.name);
console.log('Version:', providerInfo.version);
console.log('Description:', providerInfo.description);
console.log('Features:', providerInfo.features);

// Check provider health
const isHealthy = await auditManager.isHealthy();
if (!isHealthy) {
  console.error('Audit provider is not healthy!');
}
```

## Audit Event Structure

### Event Types

The vocabulary is `{target}-{action}`, the same convention as the permission
registry: target first, hyphen separated, URL-safe. Where an event is the action
a permission authorizes, the two share the slug — `page-read` authorizes,
`page-read` records — and the containing map says which is meant (#1201).

__This table is generated from the declarations in
`config/app-default-config.json` — each `ngdpbase.permissions.definitions` entry's
`audit` field (#1638) — by `npm run docs:audit` (#1207) and checked by
`npm run docs:audit:check` and `auditVocabulary.test.ts`.__ Editing it by hand fails CI. The code's
names are generated from the same declarations into `src/utils/auditEventNames.generated.ts`
by `npm run generate:permissions`, typed; `npm run lint:permissions` fails when it is stale. `On failure` is what happens when the
record cannot be written (`refuse` — the action does not complete unless the
record does; `continue` — the action proceeds and the loss is counted), and
`Recorded` is the `enabled` switch. Importance is `severity` on each record. An operator's `app-custom-config.json`
may change either; configuration is authoritative, and the change is itself
audited.

<!-- AUTO:audit-events BEGIN -->
| Event Type | Description | On failure | Recorded |
| ----- | ----- | ----- | ----- |
| `page-read` | Page read; off by default so a general-purpose deployment does not drown its log in reads. On, a records-style deployment gets who looked at what (#1129) | continue | no |
| `page-edit` | Page edited | continue | yes |
| `page-create` | Page created | continue | yes |
| `page-delete` | Page deleted; destruction, so the record must outlive the page | refuse | yes |
| `page-rename` | Page renamed | continue | yes |
| `page-export` | Page exported to a file; bulk extraction of content, gated on read until a bulk surface exists | continue | yes |
| `asset-read` | Attachment read; not recorded, read volume | continue | no |
| `asset-upload` | File uploaded | continue | yes |
| `asset-delete` | File deleted; destruction | refuse | yes |
| `asset-rename` | File renamed; recorded before the name changes, and again with the outcome | refuse | yes |
| `share-create` | Share link created; mints an anonymous-access credential, the same shape as token-mint | refuse | yes |
| `share-extend` | Share link's lifetime extended by its issuer, by up to 24 hours (#1388) | refuse | yes |
| `share-revoke` | Share link revoked; pairs with token-revoke | refuse | yes |
| `secret-reveal` | A masked configuration value shown to an administrator; the key is recorded, never the value | continue | yes |
| `comment-create` | Comment added to a page — user content written on someone's behalf, the page-edit class (#1232) | continue | yes |
| `token-mint` | Agent token minted; a credential nobody knows exists is the worst case | refuse | yes |
| `token-extend` | Agent token's expiry moved later by its owner; carries the old and new expiry (#1734) | refuse | yes |
| `proxy-grant` | Proxy grant made: someone may act for the user named in user; actor is who made it (#1762) | refuse | yes |
| `vault-proxy` | Not an action: read from a proxy grant at the vault door; the grant itself is recorded as proxy-grant | continue | no |
| `store-create` | A user's private store copy created at its door (#1414) — with key material when sealed; never the words or a key in the record | refuse | yes |
| `asset-edit` | Attachment metadata edited; EXIF/IPTC and catalog fields change provenance | continue | yes |
| `search-page` | Page search; not recorded, read volume | continue | no |
| `search-user` | Users searched for; enumerating users is disclosive in a way searching pages is not. Off by default as read volume | continue | no |
| `user-read` | User profile read; not recorded, read volume | continue | no |
| `user-edit` | Account changed in a way that alters what it may do or who holds it: roles, password, active, external, email, profile lock. Preference edits are not recorded | continue | yes |
| `user-create` | Account created; by an administrator, by self-registration, or provisioned by an identity provider | continue | yes |
| `user-delete` | Account deleted; destruction of an identity and its attribution, recorded before the delete | refuse | yes |
| `identity-manage` | Identity record or organization created, changed, deleted or linked to an account (recorded as contact-manage before #2038); metadata names the kind (person or organization), the operation and the fields changed, never their values | continue | yes |
| `admin-read` | Admin dashboard read; not recorded, read volume | continue | no |
| `executive-read` | Executive Hub read; not recorded, read volume | continue | no |
| `shared-folder-read` | A shared folder's page or file was opened (#2125): who, the folder and what. On by default: every read of a shared folder is recorded (#1775) | continue | yes |
| `comment-delete` | Comment marked deleted; who removed it and whose it was (#1232) | continue | yes |
| `vault-repair` | A vault page's leftovers moved into its vault (#1842): its shared-pool files (moved, or copied where other public pages use them) and its footnotes and comments from the public folders. Names the owner, vault and page uuid and the counts, never a title or file name. Run by the vault's owner, or for a vault that isn't sealed by someone holding admin-system | refuse | yes |
| `footnote-edit` | A page's footnote list changed — action add, import, transfer, update or delete; page content written on someone's behalf (#1233) — or a shared footnote source was changed: action create (#2454) | continue | yes |
| `page-link-rewrite` | Inbound links rewritten after a rename | continue | yes |
| `token-revoke` | Agent token revoked | refuse | yes |
| `proxy-revoke` | Proxy grant ended: revoked, or the account closed; user is the user represented, actor who ended it (#1762) | refuse | yes |
| `consent-grant` | A user accepted a document they are asked to accept (#1603): which document (core's terms-of-service or privacy-policy, or an add-on's), its version and effective date, and how (sign-up, sign-in, turning an add-on on). Recorded before the acceptance is stored, which cannot proceed without it: consent must be provable | refuse | yes |
| `consent-withdraw` | A user's acceptances ended (#1603): today only when their account is deleted, which removes their consent records; names the documents and versions they had accepted. Recorded before the records are removed | refuse | yes |
| `shared-folder-words-create` | The organization's 12 recovery words for shared folders were made and saved (#2124): the admin who was shown them, and which set (an id, never the words). Recorded before the words are saved, which cannot proceed without it | refuse | yes |
| `shared-folder-words-discard` | An administrator discarded the organization's shared-folders recovery words before the admin shown them confirmed saving them (#2124): who, which set (an id) and who it was shown to. Recorded before the words are removed, which cannot proceed without it | refuse | yes |
| `shared-folder-words-replace` | An administrator, with a fresh sign-in, replaced the organization's shared-folders recovery words with a new set they typed back (#2144): who, the new set and the set it replaced (ids, never the words) and how many folder keys were sealed for the new set. The old words stop opening the folders. Recorded before the new set is saved, which cannot proceed without it | refuse | yes |
| `vault-recovery-words-replace` | A signed-in person, with their password and a fresh sign-in, replaced the recovery words of their own vault key with a new set they typed back (#1925): who, the new set and the set it replaced (ids, never the words). The old words stop opening the key; the key and every vault's data key are unchanged. Recorded before the new recovery wrap is written, which cannot proceed without it | refuse | yes |
| `recovery-words-export` | Recovery words still waiting to be confirmed were downloaded as a file or opened to print (#2144): who, which words (the shared folders' or a user's vault key), the set's id and how, never the words. Recorded before the words are sent, which cannot proceed without it | refuse | yes |
| `shared-folder-key-create` | A shared folder's own key was made (#2124): which folder and who, never the key. Recorded before the key is saved, which cannot proceed without it | refuse | yes |
| `shared-folder-create` | An administrator created a shared folder (#2125): which folder and who. Recorded before the folder is made, which cannot proceed without it | refuse | yes |
| `shared-folder-remove` | An administrator removed an empty shared folder (#3066): which folder and who. Its place and its key are removed; recorded before anything is removed, which cannot proceed without it | refuse | yes |
| `shared-folder-seal` | An administrator encrypted the files of a shared folder that were not encrypted (#3100): which folder and who. The folder's own key is used and no key is made; recorded before any file is changed, which cannot proceed without it | refuse | yes |
| `shared-folder-access-change` | An administrator changed who may read and who may file in a shared folder on the Shared folders screen (#2126): which folder, who, and the roles before and after for each. Recorded once the folder's policies are written; a failed write is recorded as a failure, with the error, and a record that cannot be written puts the policies back | refuse | yes |
| `proxy-switch` | A signed-in session started or stopped acting for someone under a proxy grant, or opens their private store: chosen, switched-back, ended because the grant no longer allows it (grant-ended, proxy-access-off), or vault-opened; user is the user represented, actor the user signed in (#1762) | continue | yes |
| `authentication-success` | Sign-in succeeded | continue | yes |
| `authentication-failed` | Sign-in failed | continue | yes |
| `authentication-logout` | User signed out | continue | yes |
| `authorization-deny` | Access denied | continue | yes |
| `authorization-allow` | Access granted; emitter exists, nothing in production calls it | continue | yes |
| `vault-admin-access` | An administrator read or changed a page inside another person's vault that is not encrypted (ngdpbase.vaults.admin-access, #2255): the administrator is the actor, and the vault's owner, the vault and the page are named | continue | yes |
| `policy-evaluate` | Security policy evaluated; emitter exists, nothing in production calls it | continue | yes |
| `security-event` | Security violation detected; the kind is in metadata.securityEventType | continue | yes |
| `share-access` | Share link used; batched counts for keyword links, one record per page or file opened through a vault link (#1388) | continue | yes |
| `system-start` | Instance started; reports whether the previous run ended cleanly | refuse | yes |
| `system-shutdown` | Instance shut down cleanly; its absence before the next start is the signal | refuse | yes |
| `config-change` | Configuration changed by an administrator; standard so a broken audit configuration can still be repaired from the UI | continue | yes |
| `manager-state-change` | A manager changed state: degraded, disabled, failed or recovered | continue | yes |
| `posture-recorded` | Security posture at startup, compared against the previous start | refuse | yes |
| `job-started` | A background job started, and who asked for it | continue | yes |
| `review-filed` | A request was filed for review (#2072): who filed it, its id, kind, the add-on handler and the permission whose holders decide; never its summary or details | continue | yes |
| `review-assigned` | A request was assigned (#3029): who assigned it, its id, kind, handler, permission and the kind of handler it is routed to; never the note, summary, details or an email address | continue | yes |
| `review-forwarded` | A request was forwarded to another handler (#3029): who forwarded it, its id, kind, handler, permission and the kind of handler it went to; never the note, summary, details or an email address | continue | yes |
| `review-replied` | A reply was added to a request by its requester or a handler (#3030): who replied, its id, kind, handler and permission; never the reply itself | continue | yes |
| `review-withdrawn` | A request was withdrawn (#3030): who withdrew it, its id, kind, handler and permission; never the note, summary or details | continue | yes |
| `review-email-resent` | A request's generic email notice was sent again to its current email group (#3033): who sent it, its id, kind, handler and permission; never the summary, details or an email address | continue | yes |
| `review-approved` | A request was approved and the add-on's handler carried it out (#2072): who decided, its id, kind and handler; never the note, summary or details | continue | yes |
| `review-rejected` | A request was rejected (#2072): who decided, its id, kind and handler; never the note, summary or details | continue | yes |
| `review-failed` | A request was approved but the add-on's handler did not carry it out, so it stays open (#2072): who approved it, its id, kind and handler | continue | yes |
| `job-completed` | A background job finished successfully | continue | yes |
| `job-failed` | A background job failed | continue | yes |
| `job-skipped` | Scheduled slots a job passed over, by its catch-up or overlap rule | continue | yes |
| `job-interrupted` | A scheduled run stopped by shutdown and handed to the next start, which resumes it | continue | yes |
| `job-vault-pass-granted` | A person's own request gave one background job a pass to read their sealed vault while they stay signed in: who, the run and the vaults, never a key (#1920) | continue | yes |
| `job-vault-pass-used` | A background job read a person's sealed vault through its pass for the first time: who, the run and the vault, recorded once per run per vault (#1920) | continue | yes |
| `job-vault-pass-ended` | A background job's pass to a person's sealed vault ended, because their session ended or the run finished: who, the run and why (#1920) | continue | yes |
| `job-retry` | An administrator retried a scheduled run now instead of at its retry time | continue | yes |
| `job-schedule-change` | A scheduled job's rule changed; its slots are counted again from then | continue | yes |
| `page-raw-edit` | Page edited through the admin raw editor | continue | yes |
| `session-revoke` | Session revoked by an administrator | continue | yes |
| `session-clear-anonymous` | Anonymous sessions cleared | continue | yes |
| `store-takeout` | A whole private store downloaded by its owner, DECRYPTED; who took it, which store, and how much left | continue | yes |
| `store-import` | A takeout imported into its owner's private store; a bulk write — who, which store, pages and files written or skipped | continue | yes |
| `config-reset` | Every custom configuration value discarded; recorded before the reset, which cannot proceed without it | refuse | yes |
| `backup-create` | A full backup written; where it went and who asked | continue | yes |
| `backup-restore` | A restore of a backup's databases started from Admin → Backup: which backup and who asked; recorded before the fresh backup and the staging, which cannot proceed without it (#1723) | refuse | yes |
| `backup-restore-replace` | A staged database restore replaced by another before the restart applied it: which backup replaced which, and who asked; recorded first, which cannot proceed without it (#1723) | refuse | yes |
| `backup-restore-cancel` | A staged database restore cancelled before the restart applied it: which backup, who staged it and who cancelled; recorded first, which cannot proceed without it (#1723) | refuse | yes |
| `database-key-change` | A staged database key change settled at start: who staged it, when, and whether it was applied or failed; a change still waiting for the key is audited when it settles, not while it waits; never either key and not the key fingerprint (#3430) | continue | yes |
| `backup-restore-applied` | A staged restore (site or databases-only) put in place at start: which backup, when it was taken, who started the restore and which parts were applied; written into the restored audit log, so the log itself says a restore happened (#1876) | continue | yes |
| `backup-key-download` | An administrator downloaded the backup key file from the backup-key page (#2134): who, and the key's fingerprint, never the key. Recorded before the file is made, which cannot proceed without it | refuse | yes |
| `addon-install` | An add-on named in ngdpbase.addons.install installed into the data folder: package, version, sha512 and the repository its provenance names; recorded before it is written, which cannot proceed without it (#1830) | refuse | yes |
| `addon-update` | The release an installed add-on runs changed: an administrator's Update (who, the add-on, from and to version), recorded before the release is written, which cannot proceed without it; or core falling back to the previous release because the new one did not load (#2100) | refuse | yes |
| `addon-verify-failed` | An add-on refused or set aside by a check: its sha512, provenance, tarball contents, package.json, the lock file, or a changed installed folder (#1830) | continue | yes |
| `audit-export` | The audit trail exported to a file; who took a copy, in what format, with what filter | continue | yes |
| `audit-chain-restart` | Hash chain restarted, with the reason; the marker is the action and cannot half-complete | refuse | yes |
| `oidcauthorize-allow` | OpenID Connect: an app's sign-in request was allowed and a code issued (#1575) | continue | yes |
| `oidcauthorize-deny` | OpenID Connect: an app's sign-in request was refused (denied consent, sign-in required, bad request) | continue | yes |
| `oidctoken-issue` | OpenID Connect: tokens issued to an app, with the grant type that earned them | continue | yes |
| `oidctoken-error` | OpenID Connect: the token endpoint refused an app's request | continue | yes |
| `oidctoken-reuse` | OpenID Connect: a used code or refresh token was presented again; its grant was revoked (possible replay) | continue | yes |
| `oidctoken-revoke` | OpenID Connect: an access or refresh token was destroyed | continue | yes |
| `oidcgrant-revoke` | OpenID Connect: an app's grant and every token under it were revoked | continue | yes |
| `oidcuserinfo-error` | OpenID Connect: UserInfo refused a request (bad, expired or revoked token, unknown account) | continue | yes |
| `oidcserver-error` | OpenID Connect: the provider failed while handling a request | continue | yes |
| `reauth-prompt` | Step-up: an action asked for a fresh sign-in (#1525) — or refused a delegated credential that cannot give one | continue | yes |
| `reauth-success` | Step-up: the user re-authenticated, with the factor used | continue | yes |
| `reauth-network` | Step-up: a signed-in user on a trusted network added a passkey without a fresh passkey (#2780); names the address and the network | continue | yes |
| `reauth-failure` | Step-up: a re-authentication failed (wrong password, another user's passkey, throttled) | continue | yes |
| `passkey-client-error` | A passkey prompt the browser refused before reaching the server: the error name, the page's host, the browser and this site's passkey host (#2779) | continue | yes |
| `signinapproval-request` | Sign-in approval: an approval message was sent for a waiting sign-in, saying from where (IP, approximate place, browser) (#1532) | continue | yes |
| `signinapproval-open` | Sign-in approval: the approval page was opened, with the opener's IP and browser; opening changes nothing (#1532) | continue | yes |
| `signinapproval-approve` | Sign-in approval: the user pressed Approve (#1532) | continue | yes |
| `signinapproval-deny` | Sign-in approval: the user pressed Deny; that sign-in will not complete (#1532) | continue | yes |
| `signinapproval-expire` | Sign-in approval: a waiting sign-in expired before it was completed (#1532) | continue | yes |
| `emailchange-request` | A user asked to change their own email: a confirmation link was sent to the new address (#2073). Names only, never an address | continue | yes |
| `channel-add` | Channels: a verification message was sent to an address a user typed (#2663). Names the channel, never the address | continue | yes |
| `channel-verify` | Channels: a user confirmed an address and its row was written (#2663); the row's own credential-add also fires. Names the row id, never the address | continue | yes |
| `channel-send` | Channels: a message was handed to a transport (#2663): channel, kind, address row id and outcome, never the address | continue | yes |
| `channel-sendfail` | Channels: the transport refused or failed a message (#2663). Never the address | continue | yes |
| `channel-throttle` | Channels: a message was not sent because of a limit (#2663) | continue | yes |
| `channel-refuse` | Channels: a request was refused: a bad or expired link, an address that cannot be used, no such address row, an unavailable channel (#2663). Never says who holds an address | continue | yes |
| `channel-preference` | Channels: a user changed their preferred sign-in address (#2663). Names the row id, never the address | continue | yes |
| `channel-migrate` | Channels: the cutover ran (#2663): the instant and how many address rows were carried over for sign-in links. Written once; again only after a restore without the channels part | continue | yes |
| `file-migration-copy` | Files: the operator's copy-first migration of attachments into file records started or ended (#1859): phase start with the planned counts, phase end with copied, already copied, skipped and failed. The operator is named as in every operator job; never a file's name | refuse | yes |
| `emailchange-confirm` | A user's new email was confirmed by its emailed link and saved (#2073). Names only, never an address | continue | yes |
| `signinapproval-sendfail` | Sign-in approval: the approval message could not be sent (transport error, or no channel configured) (#1532) | continue | yes |
| `signinapproval-abandon` | Sign-in approval: the browser that was waiting gave up the sign-in (#1532) | continue | yes |
| `signinapproval-throttle` | Sign-in approval: another approval message was asked for too soon and not sent (#1532) | continue | yes |
| `sms-send` | A text message was handed to the transport (#1707); the number is cut to its last two digits and the body is not recorded | continue | yes |
| `sms-sendfail` | A text message the transport could not send, or threw on (#1707) | continue | yes |
| `sms-throttle` | A text message not sent because the number was over its limit for the window (#1707) | continue | yes |
| `sms-refuse` | A text message refused before the transport: none selected, not fully configured, or not an E.164 number (#1707) | continue | yes |
| `recovery-sessions-end` | Sessions ended (#1698): an administrator ended every session of an account that could not sign in safely; user is who did it, resource the account, reason what they typed. Recorded before the sessions end | refuse | yes |
| `recovery-credential-remove` | Credential removed for someone (#1698): an administrator removed a lost passkey or device from an account that could not sign in; user is who did it, resource the account, reason what they typed. Recorded before it is removed | refuse | yes |
| `invitation-send` | Invitation sent (#2049): a one-time link emailed to a new user to set up their sign-in; user is who sent it, resource the account invited. A credential nobody knows exists is the worst case, so it is recorded before the link exists | refuse | yes |
| `invitation-use` | Invitation used (#2049): the invited user opened their link and was signed in once; the link is spent | continue | yes |
| `invitation-cancel` | Invitation cancelled (#2049): an administrator cancelled it or sent a new one, the email could not be sent, or the account was deleted; the link stops working | refuse | yes |
| `invitation-expire` | Invitation expired (#2049): the link was not used in time and was removed | continue | yes |
<!-- AUTO:audit-events END -->

#### Retired names

Two earlier conventions are retired: the bare snake_case names (`access_decision`,
`authentication`, `policy_evaluation`, `security_event`, `share_access`,
`share_create`, `share_revoke`, retired by #1115) and the dotted names
(`page.delete`, `token.mint`, `admin.sessions.revoke`, retired by #1201). Records
already on disk keep the name they were written with and are __not__ mapped
forward: a filter for `security-event` does not return `security.event` or `security_event` rows.
The #1115 resolver that mapped the snake_case names is gone with #1201, on the
decision that the trail was days old and may die.

#### What is deliberately not recorded

`authorization-allow` has an emitter but nothing reaches it: `PolicyInformationPoint`
records denials only; what was allowed is recorded by the enforcement point as the
action's own event (`page-edit`, `asset-upload`). An allow fires on every page view, which is the
read-volume `auditRegistry` exempts `page-read` for and that #334 was filed
about. A denial is rare and is the half a security assessment asks about.

`page-read` ships switched off (#1129, #1203): the emitter exists
unconditionally, and `enabled` on its permission entry's `audit` field decides
at runtime whether it fires. Off — the default — a general-purpose deployment
does not drown its log in reads; on, a records-style deployment gets access
accounting, recorded at the moment view access is granted. The same switch is
how the other read-volume events (`asset-read`, `search-page`, `user-read`,
`admin-read`) are declared, and `recordAuditEvent` honours it for every event.

### Result Values

- `allow` - Operation was permitted
- `deny` - Operation was denied
- `error` - Operation failed due to error
- `success` - Operation completed successfully
- `failure` - Operation failed

### Severity Levels

- `low` - Normal operations, informational
- `medium` - Important events, access denials
- `high` - Security concerns, administrative actions
- `critical` - Security breaches, system compromises

### Complete Event Structure

```javascript
{
  id: 'uuid-string',                    // Auto-generated UUID
  timestamp: '2025-01-15T10:30:00.000Z', // ISO 8601 timestamp
  level: 'info',                         // Log level (debug, info, warn, error)
  eventType: 'page-edit',                // Type of event (see Event Types)
  user: 'john.doe',                      // The account acted on (under a proxy grant: the user represented)
  actor: 'jane.roe',                     // Only under a proxy grant (#1762): who actually did it; absent otherwise
  userId: 'user-123',                    // Internal user ID
  sessionId: 'session-456',              // Session identifier
  ipAddress: '192.168.1.100',            // Client IP address
  userAgent: 'Mozilla/5.0...',           // Client user agent
  resource: '/view/HomePage',            // Resource being accessed
  resourceType: 'page',                  // Type of resource
  action: 'edit',                        // Action performed
  result: 'allow',                       // Result (allow, deny, error)
  reason: 'User has edit permission',    // Human-readable reason
  policyId: 'policy-editor',             // Policy ID that made decision
  policyName: 'Editor Access',           // Human-readable policy name
  context: {                             // Additional context
    requiredRole: 'editor',
    userRole: 'editor'
  },
  metadata: {                            // Event-specific metadata
    pageId: 'page-789',
    version: 5,
    changes: ['title', 'content']
  },
  duration: 150,                         // Operation duration in ms
  severity: 'low'                        // Severity level
}
```

## API Reference

### AuditManager Methods

#### initialize(config)

Initialize the AuditManager with provider configuration.

```javascript
await auditManager.initialize(config);
```

__Parameters:__

- `config` (Object): Configuration object (optional, uses ConfigurationManager if not provided)

__Returns:__ `Promise<void>`

#### logAuditEvent(auditEvent)

Hand a record to the configured provider. This is the sink method `recordAuditEvent` calls; an emitter never calls it directly, because that skips the `enabled` switch, the `on-failure` rule and the outcome (see [Basic Audit Logging](#basic-audit-logging)).

```javascript
const eventId = await auditManager.logAuditEvent({
  eventType: 'page-edit',
  user: 'john.doe',
  resource: '/view/HomePage',
  action: 'read',
  result: 'allow',
  severity: 'low'
});
```

__Parameters:__

- `auditEvent` (Object): Audit event data (see Event Structure)

__Returns:__ `Promise<string>` - Event ID

#### searchAuditLogs(filters, options)

Search audit logs with filters and options.

```javascript
const results = await auditManager.searchAuditLogs(
  { user: 'john.doe', eventType: 'page-edit' },
  { limit: 50, sortOrder: 'desc' }
);
```

__Parameters:__

- `filters` (Object): Search filters
  - `user` (string): Filter by username
  - `eventType` (string): Filter by event type
  - `result` (string): Filter by result (allow, deny, error)
  - `severity` (string): Filter by severity
  - `resource` (string): Filter by resource
  - `action` (string): Filter by action
  - `startDate` (string): Filter by start date (ISO 8601)
  - `endDate` (string): Filter by end date (ISO 8601)
- `options` (Object): Search options
  - `limit` (number): Maximum results (default: 100)
  - `offset` (number): Result offset (default: 0)
  - `sortBy` (string): Sort field (default: 'timestamp')
  - `sortOrder` (string): Sort order 'asc' or 'desc' (default: 'desc')
- `caller` (PermissionSubject): who is asking, the request's subject. Required: the manager asks the PDP for `admin-system` (`audit-export` for an export) with this subject and refuses (`AuditQueryForbiddenError`) without it. `getAuditStats(filters, caller)` and `exportAuditLogs(filters, format, caller)` take it the same way. A user reads the entries about themselves through [searchEntriesAbout](#searchentriesaboutperson-options-caller).

__Returns:__ `Promise<Object>`

```javascript
{
  results: Array<AuditEvent>,  // Array of audit events
  total: number,               // Total matching events
  limit: number,               // Requested limit
  offset: number,              // Requested offset
  hasMore: boolean             // More results available
}
```

#### searchEntriesAbout(person, options, caller)

The entries about one user, newest first, a page at a time ([#1537](https://github.com/jwilleke/ngdpbase/issues/1537)): the one audit log, filtered, never a second store. A row is about the user when the user is its `user` (the account acted on, or the user represented under a proxy grant) or the owner of the resource it names, `metadata.owner` (where token, private-store and share rows carry it today; an add-on's rows carry it once [#1823](https://github.com/jwilleke/ngdpbase/issues/1823) lands). From [#2041](https://github.com/jwilleke/ngdpbase/issues/2041) on, `metadata.owner` is the owner's identity `@id`; older rows name the owner by username and are never rewritten. New rows also carry the owner's username in `metadata.ownerUser` (the database provider's `owner_user` column), so an account's rows still list after it is deleted. The manager looks up the user's `@id` (`IdentityManager.getByUserIdentifier`, system context, after the caller is decided) and hands it to the provider as `ownerId`, so both match. Being only a row's `actor` does not make it about the user ([#1825](https://github.com/jwilleke/ngdpbase/issues/1825)): under a proxy grant the actor acted for someone else, and the row is that person's data. Reading it removes nothing.

```javascript
const page = await auditManager.searchEntriesAbout('jim', { limit: 50, offset: 0, view: 'normal' }, ctx.subject);
```

- `person` (string): the username whose entries are listed
- `options`: `limit` (default 100, capped by the provider: `ngdpbase.audit.provider.database.max-results`), `offset`, and `view` ([#1825](https://github.com/jwilleke/ngdpbase/issues/1825)): `all` (the default) is every row about the user; `normal` leaves out the user's own actions and refusals, those whose `user` is the person and whose `actor` is unset or the person (a share link runs as the anonymous account, a proxy carries another `actor`, so neither is left out). The filter runs in the provider before `limit` and `offset`, so `total` and `hasMore` count what the view shows. The signed-in person's page is `/profile/access`, Normal by default and `?view=all` for every row.
- `caller` (PermissionSubject): the request's subject. The PDP decides with it: `profile-manage` (every account holds it) when `caller.username` is `person`, `admin-system` for anyone else's. Under a proxy grant the subject's username is the user represented and the PDP bounds the answer by the grant. A refusal is `AuditQueryForbiddenError`.

__Returns:__ the same page shape as `searchAuditLogs`. The database provider answers from indexed columns; the file provider from the records it holds in memory (the newest 10,000); a provider that cannot answer (the null provider) rejects rather than returning an empty page.

#### signInActivity(person, caller)

One person's own sign-in activity, newest first ([#1766](https://github.com/jwilleke/ngdpbase/issues/1766)): the page at `/profile/sign-in-activity`, linked from the profile beside "Who has read or changed your data". It lists, from the one audit log and never a second store:

- their sign-ins (`authentication-success`: when, `context.loginMethod`, the address and the browser) and failed attempts (`authentication-failed`), which the page groups by address and local day before it pages, so a group is never split across pages;
- changes to their credentials (`user-edit` with `credential-add`, `credential-remove` or `credential-rename`, and `recovery-credential-remove`) and tokens (`token-mint`, `token-revoke`, `token-extend`), whoever made them;
- anything done for them under a proxy grant (they are the `user`, another person the `actor`), worded "Jim acted for you" (the actor's name) and always shown.

The page has no impersonation wording yet; it waits on the records [#1763](https://github.com/jwilleke/ngdpbase/issues/1763) will write.

```javascript
const found = await auditManager.signInActivity('jim', ctx.subject);
// found: { results, truncated }, newest first
```

- `person` (string): the username; it must be the caller's own. The manager refuses any other person with `AuditQueryForbiddenError`, an administrator included (the audit search is how an administrator reads the log). The route passes the signed-in user and reads nothing from the request.
- `caller` (PermissionSubject): the PDP decides `profile-manage` with it, as for `searchEntriesAbout`.

__Retention:__ the page is kept as long as the audit log (`ngdpbase.audit.retentiondays`), with no setting of its own. The database provider reads the retained table. The file provider reads the live log and every archive inside retention, not the records held in memory: an archive is read while its modification time (its newest record) is inside the window, the same test the retention job removes it by. `truncated` is true when a file could not be read or there were more than 20,000 rows (the newest are kept), and the page then says the list may be short. A provider that cannot answer rejects rather than returning an empty list.

__Signals:__ the route logs `[profile] sign-in-activity.viewed user=… rows=… total=… truncated=…` (info), `sign-in-activity.refused user=…` (warn) and `sign-in-activity.failed user=…` (error).

#### authenticationRecord(id)

One `authentication-success` record by its id ([#1523](https://github.com/jwilleke/ngdpbase/issues/1523)), for AuthManager's check of a remembered browser: its row names the record of the sign-in that remembered it.

```javascript
const record = await auditManager.authenticationRecord(device.auditId);
// { id, user, loginMethod, amr } or null
```

__Returns:__ only those four fields, never the rest of the record, so it asks no caller. Null when there is no such record, it is not an `authentication-success`, or the provider cannot look one up. It reads through the provider's `findRecordById(id)`: the database provider by its unique `id` index (a queued record first); the file provider from its queue and memory, then the live log and its archives, newest first, parsing only a line that holds the id. The base provider, and so the null and cloud providers, answer null. `logAuthentication` returns `{ outcome, id }`, the id when the record was recorded, and writes a completed sign-in's `amr` into the record's `context`.

#### getAuditStats(filters)

Get aggregated statistics for audit logs.

```javascript
const stats = await auditManager.getAuditStats({ severity: 'high' });
```

__Parameters:__

- `filters` (Object): Optional filters (same as searchAuditLogs)

__Returns:__ `Promise<Object>`

```javascript
{
  totalEvents: number,                    // Total event count
  eventsByType: { [type]: count },        // Events grouped by type
  eventsByResult: { [result]: count },    // Events grouped by result
  eventsBySeverity: { [severity]: count }, // Events grouped by severity
  eventsByUser: { [user]: count },        // Events grouped by user
  recentActivity: Array<AuditEvent>,      // Last 10 events
  securityIncidents: number               // High/critical severity count
}
```

#### exportAuditLogs(filters, format)

Export audit logs in JSON or CSV format.

```javascript
const csvData = await auditManager.exportAuditLogs(
  { startDate: '2025-01-01' },
  'csv'
);
```

__Parameters:__

- `filters` (Object): Export filters (same as searchAuditLogs)
- `format` (string): Export format ('json' or 'csv', default: 'json')

__Returns:__ `Promise<string>` - Exported data as string

#### flush()

Flush pending audit events to storage immediately.

```javascript
await auditManager.flush();
```

__Returns:__ `Promise<void>`

#### isHealthy()

Check if the audit provider is healthy and operational.

```javascript
const healthy = await auditManager.isHealthy();
```

__Returns:__ `Promise<boolean>`

#### getProviderInfo()

Get information about the current audit provider.

```javascript
const info = auditManager.getProviderInfo();
```

__Returns:__ `Object`

```javascript
{
  name: string,         // Provider name
  version: string,      // Provider version
  description: string,  // Human-readable description
  features: Array       // Supported features
}
```

#### close()

Close the audit manager and cleanup resources.

```javascript
await auditManager.close();
```

__Returns:__ `Promise<void>`

## Integration with Other Managers

Who records what is decided once ([audit developer guide — Who records what](../guides/audit-developer-guide.md#who-records-what)):

- The manager that guards a resource records each action it carried out, at its own door, with the actor from the caller's context: `PageManager` the `page-*` events, `AttachmentManager` the `asset-*` events, `AgentTokenManager` the `token-*` events, an add-on's manager its own declared events.
- Every refusal is core's: page and media doors record `authorization-deny` through `PolicyInformationPoint`; `ApiContext.enforceDeny` will record the same for every other refusal (not built yet, #1825).
- `PolicyDecisionPoint` decides and records nothing.

Each records through `recordAuditEvent`, as in [Basic Audit Logging](#basic-audit-logging). A `refuse` event is recorded before the action and its failure is let propagate, so the action does not complete unrecorded (`AgentTokenManager.mint`, `ShareManager.issue`, `UserManager.deleteUser`).

## Best Practices

### 1. Event Granularity

__✅ Do:__

- Log security-relevant events (authentication, authorization, access)
- Log administrative actions (user creation, config changes)
- Log data modifications (create, update, delete)

__❌ Don't:__

- Log every single page view in production (can overwhelm storage)
- Log sensitive data (passwords, tokens, personal info)
- Log non-deterministic data that changes on every run

### 2. Severity Classification

```javascript
// Critical: Security breaches, system compromises
severity: 'critical'  // SQL injection, unauthorized admin access

// High: Administrative actions, user deletion
severity: 'high'      // User account deletion, config changes

// Medium: Access denials, failed authentication
severity: 'medium'    // Login failures, permission denials

// Low: Normal operations, successful access
severity: 'low'       // Page views, successful authentication
```

### 3. Context and Metadata

__Good Event:__

```javascript
{
  eventType: 'authorization-deny',
  user: 'john.doe',
  resource: '/view/PrivatePage',
  action: 'edit',
  result: 'deny',
  reason: 'User lacks required role: admin',
  policyId: 'policy-admin-only',
  policyName: 'Admin Only Edit',
  severity: 'medium',
  context: {
    userRoles: ['viewer', 'editor'],
    requiredRole: 'admin',
    policyType: 'role-based'
  },
  metadata: {
    pageId: 'page-789',
    pageOwner: 'admin-user'
  }
}
```

__Poor Event:__

```javascript
{
  eventType: 'deny',
  user: 'john.doe',
  result: 'deny'
  // Missing: reason, context, severity, resource details
}
```

### 4. Performance Considerations

```javascript
// Emit through recordAuditEvent (never logAuditEvent directly)
await recordAuditEvent(sink, event);

// Batch flush for high-volume scenarios
// FileAuditProvider queues events and flushes periodically

// Use appropriate retention policies
"ngdpbase.audit.retentiondays": 90  // Balance compliance vs storage

// Consider provider scalability
// FileAuditProvider: Single instance, moderate volume
// DatabaseAuditProvider: high volume, indexed queries (SQLite: one instance per database file)
// CloudAuditProvider: Enterprise scale, distributed
```

### 5. Compliance and Privacy

```javascript
// DO include:
{
  user: 'john.doe',           // Username (not email)
  userId: 'user-123',         // Internal ID
  ipAddress: '192.168.1.100', // IP address (may need anonymization)
  resource: '/view/PageName',
  action: 'edit'
}

// DON'T include:
{
  password: 'secret123',      // Never log passwords
  token: 'jwt-token',         // Never log auth tokens
  ssn: '123-45-6789',         // Never log PII
  creditCard: '4111...',      // Never log payment info
}

// Consider GDPR/privacy:
// - Anonymize IP addresses after retention period
// - Provide user data export mechanism
// - Implement user data deletion (right to be forgotten)
```

### 6. Error Handling

What happens when a record cannot be written is the event's declared `on-failure`, not the call site's choice:

- `continue`: `recordAuditEvent` returns `dropped`, counts the loss and surfaces it on the dashboard; the action proceeds. Do not wrap it in another try/catch.
- `refuse`: `recordAuditEvent` throws. Let it propagate; never catch-and-continue, because that completes the action without its record.

If the provider cannot be used at all, AuditManager falls back to `NullAuditProvider` and marks the instance degraded (`ngdpbase.audit.on-failure: continue`), or holds the instance in maintenance mode (`refuse-boot`).

## Troubleshooting

### Common Issues

#### 1. Audit Events Not Being Logged

__Symptoms:__

- No entries in audit log file
- Search returns empty results

__Diagnosis:__

```javascript
// Check if auditing is enabled
const config = engine.getManager('ConfigurationManager');
const enabled = config.getProperty('ngdpbase.audit.enabled');
console.log('Audit enabled:', enabled);

// Check provider health
const auditManager = engine.getManager('AuditManager');
const healthy = await auditManager.isHealthy();
console.log('Provider healthy:', healthy);

// Check provider info
const info = auditManager.getProviderInfo();
console.log('Provider:', info.name);
```

__Solutions:__

- Ensure `ngdpbase.audit.enabled` is `true`
- Check log directory permissions for FileAuditProvider
- Verify provider configuration is correct
- Check server logs for initialization errors

#### 2. FileAuditProvider Health Check Failures

__Symptoms:__

```text
[FileAuditProvider] Health check failed: ENOENT: no such file or directory
```

__Cause:__ Health check tries to delete test file before verifying it exists

__Solution:__ This is a minor issue that doesn't affect functionality. The provider falls back gracefully. Can be fixed by updating [isHealthy()](../src/providers/FileAuditProvider.js:408):

```javascript
async isHealthy() {
  try {
    const testFile = path.join(this.config.logDirectory, '.health_check');
    await fs.writeFile(testFile, 'test');
    if (await fs.pathExists(testFile)) {  // Add this check
      await fs.unlink(testFile);
    }
    return true;
  } catch (error) {
    logger.error('[FileAuditProvider] Health check failed:', error);
    return false;
  }
}
```

#### 3. High Memory Usage

__Symptoms:__

- Node process memory grows continuously
- System becomes slow over time

__Cause:__ Large audit queue or too many events in memory

__Solutions:__

```json
{
  "ngdpbase.audit.maxqueuesize": 500,      // Reduce queue size
  "ngdpbase.audit.flushinterval": 10000,   // Flush more frequently
  "ngdpbase.audit.retentiondays": 30       // Shorter retention
}
```

#### 4. Search Performance Issues

__Symptoms:__

- Slow search queries
- High CPU during search

__Cause:__ FileAuditProvider loads recent events into memory for search

__Solutions:__

- Reduce in-memory log count (FileAuditProvider keeps last 1000 events)
- Use DatabaseAuditProvider for high-volume scenarios: its queries use indexes, not the in-memory window
- Implement pagination with smaller `limit` values

```javascript
// Use pagination for large result sets
const results = await auditManager.searchAuditLogs(
  { startDate: '2025-01-01' },
  { limit: 50, offset: 0 }  // Paginate results
);
```

#### 5. Disk Space Issues (FileAuditProvider)

__Symptoms:__

- Disk full errors
- Application stops logging

__Solutions:__

```json
{
  "ngdpbase.audit.provider.file.maxfilesize": "5MB",  // Smaller files
  "ngdpbase.audit.provider.file.maxfiles": 5,         // Fewer archives
  "ngdpbase.audit.retentiondays": 30                  // Shorter retention
}
```

Implement log rotation monitoring:

```javascript
// Check log directory size
const logDir = config.get('ngdpbase.audit.provider.file.logdirectory');
const stats = await fs.stat(path.join(logDir, 'audit.log'));
if (stats.size > 50 * 1024 * 1024) {  // 50MB
  logger.warn('Audit log file is large, consider cleanup');
}
```

### Debug Mode

Enable debug logging to diagnose issues:

```json
{
  "ngdpbase.audit.loglevel": "debug"
}
```

This will output detailed information about audit operations:

```text
[FileAuditProvider] Flushed 50 audit events to disk
[FileAuditProvider] Loaded 1000 recent audit logs
[AuditManager] Provider health check: true
```

## Migration from Old Configuration

### Configuration Key Changes

| Old Key (Deprecated) | New Key (Issue #102) |
| --------------------- | ---------------------- |
| `audit.enabled` | `ngdpbase.audit.enabled` |
| `audit.logFile` | `ngdpbase.audit.provider.file.auditfilename` |
| `audit.retention` | `ngdpbase.audit.retentiondays` |
| `audit.includeContext` | Removed (always included in context field) |
| N/A | `ngdpbase.audit.provider` (NEW) |
| N/A | `ngdpbase.audit.provider.default` (NEW) |

### Migration Steps

1. __Update Configuration Keys:__

   Old format:

   ```json
   {
     "audit.enabled": true,
     "audit.logFile": "audit.log",
     "audit.retention": 90,
     "audit.includeContext": true
   }
   ```

   New format:

   ```json
   {
     "ngdpbase.audit.enabled": true,
     "ngdpbase.audit.provider": "fileauditprovider",
     "ngdpbase.audit.provider.file.auditfilename": "audit.log",
     "ngdpbase.audit.retentiondays": 90
   }
   ```

2. __Update Code References:__

   Old code:

   ```javascript
   const enabled = config.get('audit.enabled');
   ```

   New code:

   ```javascript
   const enabled = config.get('ngdpbase.audit.enabled');
   ```

3. __Test Migration:__

   ```bash
   # Backup old logs
   cp -r logs logs.backup

   # Restart with new configuration
   ./server.sh restart

   # Verify audit logging works
   tail -f logs/audit.log
   ```

## Future Enhancements

### Planned Features

1. __DatabaseAuditProvider__ — built on SQLite in [#1537](https://github.com/jwilleke/ngdpbase/issues/1537); other database engines are not planned

2. __CloudAuditProvider Implementation__
   - AWS CloudWatch Logs integration
   - Azure Monitor Logs integration
   - Google Cloud Logging integration
   - Automatic credential detection (IAM roles, service principals)
   - Batch uploads for cost optimization

3. __Advanced Search Capabilities__
   - Full-text search across all event fields
   - Complex query language (AND, OR, NOT operators)
   - Saved search queries
   - Search result highlighting

4. __Alerting and Notifications__
   - Real-time alerts for critical events
   - Email/Slack/webhook notifications
   - Configurable alert rules
   - Alert aggregation and throttling

5. __Audit Dashboard__
   - Web-based audit log viewer
   - Real-time event streaming
   - Visual analytics and charts
   - Export and reporting tools

6. __Compliance Reports__
   - Pre-built compliance reports (SOC2, GDPR, HIPAA)
   - Automated report generation
   - PDF/HTML export formats
   - Scheduled report delivery

7. __Event Correlation__
   - Link related events (session tracking)
   - User behavior analytics
   - Anomaly detection
   - Security incident timelines

## Performance Benchmarks

### FileAuditProvider

| Operation | Events/sec | Latency (p95) | Memory | Notes |
 | ----------- | ----------- | --------------- | --------- | ------- |
| logAuditEvent | 10,000 | <1ms | 50MB | Queue-based, async flush |
| searchAuditLogs | 1,000 | 5ms | 100MB | In-memory search (1000 events) |
| exportAuditLogs | 100 | 500ms | 150MB | Limited to 10,000 events |
| getAuditStats | 500 | 10ms | 120MB | Aggregation on 10,000 events |

__Recommendations:__

- Single instance: up to 100,000 events/day
- Higher volume: use DatabaseAuditProvider instead

### DatabaseAuditProvider

Not measured. `continue` records are written in one transaction per flush (`ngdpbase.audit.flushinterval`, `maxqueuesize`); a `refuse` record commits the queue and itself before the action goes on. Searches, stats and the entries about one user are SQL over indexed columns (time, type, user, actor, owner, resource), a page at a time, never more than `ngdpbase.audit.provider.database.max-results` rows.

## Backup and restore

With `fileauditprovider` the audit log is in a backup ([#1876](https://github.com/jwilleke/ngdpbase/issues/1876)): `AuditManager.backup()` asks the provider's `backupFiles()`, which flushes the queue and writes the live log and every archive as `<stem>.audit.tar` (`.tar.enc` under the backup key), the archive named and keyed by BackupManager (`options.archive`, [#1985](https://github.com/jwilleke/ngdpbase/issues/1985)); the audit files are not one folder, so this is special handling, not a declaration — the audit files only, never the application logs in the same folder. A provider that keeps no files is not in the file backup: with `databaseauditprovider` the records are rows in the application database, so they are in `DatabaseManager`'s copy of it, which writes the audit queue first ([#1537](https://github.com/jwilleke/ngdpbase/issues/1537)), and they come back when the databases are restored; AuditManager's entry says so in its note. On such a site, a backup that holds audit files (taken while the file provider was active) restores without them: `restore()` stages nothing for them and does not fail, and BackupManager names "the audit log" among the parts not restored. The files stay in the backup. A restore is staged (`restoreIsStaged()` is true): `stageRestore()` reads the archive BackupManager checks (`options.readArchive`), refuses one holding anything but audit files, and extracts it to `audit.log.staged/`, recorded through the `siteRestore` restore option. At the next start, before the chain head is read, through BackupManager's `applyStagedPartAtStart` ([#1986](https://github.com/jwilleke/ngdpbase/issues/1986)), every audit file now in the folder (newer archives included) moves into `audit.log.pre-restore/` and the backup's take their place. The chain then resumes from the backup's last record and verifies; the records written after the backup verify in the pre-restore folder; a chain-head witness holds heads past the restored log, which that folder answers. See the [backup and restore guide](../guides/backup-restore-guide.md#what-each-staged-part-does-at-the-restart).

## Security Considerations

### Data Protection

1. __Encryption at Rest:__
   - FileAuditProvider: Use OS-level encryption (FileVault, BitLocker, LUKS)
   - DatabaseAuditProvider: set `NGDPBASE_DATABASE_KEY`, so the application database is SQLCipher-encrypted; without it the provider still runs, warns at start, and reports `encryptedAtRest: false`
   - CloudAuditProvider: Enable cloud service encryption

2. __Encryption in Transit:__
   - DatabaseAuditProvider: none needed — the database is a local file on `DatabaseManager`'s connection
   - CloudAuditProvider: HTTPS APIs only

3. __Access Control:__
   - Restrict log file permissions (0600 or 0640)
   - Use database user with minimal privileges
   - Use IAM roles for cloud services

### Audit Log Integrity

1. __Tamper Detection:__
   - Consider implementing log signing (HMAC)
   - Use write-once storage for compliance
   - Regular integrity checks

2. __Separation of Duties:__
   - Audit logs should be inaccessible to audited users
   - Separate audit admin role from system admin
   - Forward logs to external system (SIEM)

3. __Retention and Deletion:__
   - Follow legal/compliance requirements
   - Implement secure deletion (overwrite, not just delete)
   - Document retention policies

## References

- [BaseAuditProvider](../src/providers/BaseAuditProvider.js) - Base provider interface
- [FileAuditProvider](../src/providers/FileAuditProvider.js) - File-based implementation
- [NullAuditProvider](../src/providers/NullAuditProvider.js) - No-op implementation
- [AuditManager](../src/managers/AuditManager.ts) - Manager implementation
- [GitHub Issue #102](https://github.com/jwilleke/ngdpbase/issues/102) - Configuration refactoring
- [OWASP Logging Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html)
- [NIST SP 800-92: Guide to Computer Security Log Management](https://csrc.nist.gov/publications/detail/sp/800-92/final)
