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

/**
 * Reads of an optional key that the check cannot see and that no config needs to
 * declare: the key is built at run time, or it is a retired alias read only to
 * warn. `ConfigurationManager.getProperty` stays silent for these, each with the
 * reason, so a clean boot of the shipped config logs no undeclared-key warning
 * (#1190). `npm run lint:config-keys` does not read this list: it checks
 * literal keys only.
 */
export const CONFIG_KEY_PROBES: ReadonlyArray<{ readonly pattern: RegExp; readonly reason: string }> = [
  {
    pattern: /^ngdpbase\.addons\.[a-z0-9-]+\.enabled$/,
    reason: 'An add-on declares its own switch in its default-config.json; the core asks for the switch of any add-on named, installed or not.'
  },
  {
    pattern: /^ngdpbase\.markup\.handlers\.[A-Za-z0-9-]+\.(?:enabled|priority)$/,
    reason: 'An optional override of a markup handler\'s own enabled and priority, read for every registered handler (MarkupParser); the handler holds the default.'
  },
  {
    pattern: /^ngdpbase\.jobs\.[a-z0-9.-]+\.(?:enabled|schedule)$/,
    reason: 'An optional override of one background job\'s schedule or pause switch, read for every registered job (BackgroundJobManager); the job holds the default.'
  },
  {
    pattern: /^ngdpbase\.filters\.[a-z-]+\.enabled$/,
    reason: 'BaseFilter asks for the switch of every filter kind; SecurityFilter has no off switch, so none is shipped.'
  },
  {
    pattern: /^ngdpbase\.page\.provider\.filesystem\.private\.files\.[a-z]+$/,
    reason: 'An optional override of a private-store file name; the name lives in DEFAULT_PRIVATE_STORE_LAYOUT, and declaring it here would be a second copy.'
  },
  {
    pattern: /^ngdpbase\.config\.secret-keys$/,
    reason: 'The retired alias of ngdpbase.config.sensitive-values (#1750), read only to warn that it is ignored; declaring it would hide that warning.'
  }
];

/** True when a read of `key` is a deliberate probe of an optional key, not a possible misspelling. */
export function isProbedKey(key: string): boolean {
  return CONFIG_KEY_PROBES.some((probe) => probe.pattern.test(key));
}
