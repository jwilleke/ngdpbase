/**
 * Config keys that code reads and no shipped config declares, each with the
 * reason it is deliberately unshipped (#1190).
 *
 * One list, two readers: `npm run lint:config-keys` (scripts/check-config-keys.ts)
 * fails when a key read is in neither a shipped config nor here, and
 * `ConfigurationManager.getProperty` stays silent for a key listed here and
 * warns once for a key in neither place. It lives under `src/` because the
 * runtime image carries `dist/`, not `scripts/`.
 *
 * The check also fails when an entry is declared now or read by no code, so
 * the list only shrinks.
 */
export const CONFIG_KEY_ALLOWLIST: Readonly<Record<string, string>> = {
  'ngdpbase.access-control.business-hours.days':
    'Read only by ConfigurationManager.getAccessControlConfig, which nothing calls. Remove the getter rather than declare a key nothing uses (#1190).',
  'ngdpbase.access-control.business-hours.end':
    'Read only by ConfigurationManager.getAccessControlConfig, which nothing calls. Remove the getter rather than declare a key nothing uses (#1190).',
  'ngdpbase.access-control.business-hours.start':
    'Read only by ConfigurationManager.getAccessControlConfig, which nothing calls. Remove the getter rather than declare a key nothing uses (#1190).',
  'ngdpbase.addons.page-reseed':
    'Retired (#2389): read only to log that it is ignored. Declaring it would hide that warning from an old config.',
  'ngdpbase.asset.page-assets-index':
    'Question for the operator role: the code falls back to ./data/... while its sibling paths use ${FAST_STORAGE}/... . Declaring either changes where an existing instance finds this file, so it stays unshipped until that is decided (#1190).',
  'ngdpbase.audit.include-context.decision':
    'Read only by ConfigurationManager.getAuditConfig, which nothing calls. Remove the getter rather than declare a key nothing uses (#1190).',
  'ngdpbase.audit.include-context.ip':
    'Read only by ConfigurationManager.getAuditConfig, which nothing calls. Remove the getter rather than declare a key nothing uses (#1190).',
  'ngdpbase.audit.include-context.reason':
    'Read only by ConfigurationManager.getAuditConfig, which nothing calls. Remove the getter rather than declare a key nothing uses (#1190).',
  'ngdpbase.audit.include-context.timestamp':
    'Read only by ConfigurationManager.getAuditConfig, which nothing calls. Remove the getter rather than declare a key nothing uses (#1190).',
  'ngdpbase.audit.include-context.user-agent':
    'Read only by ConfigurationManager.getAuditConfig, which nothing calls. Remove the getter rather than declare a key nothing uses (#1190).',
  'ngdpbase.audit.provider.cloud.loggroup':
    'CloudAuditProvider is a stub with no cloud client yet (TODO in the file). The defaults stay in code until the provider is implemented.',
  'ngdpbase.audit.provider.cloud.logstream':
    'CloudAuditProvider is a stub with no cloud client yet (TODO in the file). The defaults stay in code until the provider is implemented.',
  'ngdpbase.audit.provider.cloud.region':
    'CloudAuditProvider is a stub with no cloud client yet (TODO in the file). The defaults stay in code until the provider is implemented.',
  'ngdpbase.audit.provider.cloud.service':
    'CloudAuditProvider is a stub with no cloud client yet (TODO in the file). The defaults stay in code until the provider is implemented.',
  'ngdpbase.audit.read-events':
    'Retired (#1203): read only to log that it is ignored, and to name ngdpbase.audit.events. Declaring it would hide that warning.',
  'ngdpbase.import.runs-dir':
    'Question for the operator role: the code falls back to ./data/... while its sibling paths use ${FAST_STORAGE}/... . Declaring either changes where an existing instance finds this file, so it stays unshipped until that is decided (#1190).',
  'ngdpbase.interwiki.open-in-new-window':
    'InterWikiLinkHandler reads this name, but the config declares ngdpbase.interwiki.sites as one object and ngdpbase.interwiki.options.openInNewWindow, and Admin saves to those. Fix the reader, not the config (#1190).',
  'ngdpbase.interwiki.sites.C2':
    'InterWikiLinkHandler reads this name, but the config declares ngdpbase.interwiki.sites as one object and ngdpbase.interwiki.options.openInNewWindow, and Admin saves to those. Fix the reader, not the config (#1190).',
  'ngdpbase.interwiki.sites.JSPWiki':
    'InterWikiLinkHandler reads this name, but the config declares ngdpbase.interwiki.sites as one object and ngdpbase.interwiki.options.openInNewWindow, and Admin saves to those. Fix the reader, not the config (#1190).',
  'ngdpbase.interwiki.sites.MeatBall':
    'InterWikiLinkHandler reads this name, but the config declares ngdpbase.interwiki.sites as one object and ngdpbase.interwiki.options.openInNewWindow, and Admin saves to those. Fix the reader, not the config (#1190).',
  'ngdpbase.interwiki.sites.Wikipedia':
    'InterWikiLinkHandler reads this name, but the config declares ngdpbase.interwiki.sites as one object and ngdpbase.interwiki.options.openInNewWindow, and Admin saves to those. Fix the reader, not the config (#1190).',
  'ngdpbase.media.index.file':
    'Question for the operator role: the code falls back to ${FAST_STORAGE}/... (./data when unset); declaring ${FAST_STORAGE} changes the unset case, so it stays unshipped until that is decided (#1190).',
  'ngdpbase.media.thumbnail.dir':
    'Question for the operator role: the code falls back to ${FAST_STORAGE}/... (./data when unset); declaring ${FAST_STORAGE} changes the unset case, so it stays unshipped until that is decided (#1190).'
};
