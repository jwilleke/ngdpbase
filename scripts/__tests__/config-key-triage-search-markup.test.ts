/**
 * #1190 step 2, slice 2: the search, markup, logging and style keys that code
 * read but no shipped config declared, and the allow-list entries that stay.
 *
 * 1. Each declared key carries the value its reading code falls back to, so
 *    declaring it changes nothing at run time. The file named above each group
 *    holds the fallback.
 * 2. Each key left on the allow-list says why it is not shipped. "pending
 *    triage" is not a reason.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_KEY_ALLOWLIST } from '../../src/utils/configKeyAllowlist';

const ROOT = path.resolve(__dirname, '..', '..');
const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/app-default-config.json'), 'utf8')) as Record<string, unknown>;
const allowList: Record<string, string> = CONFIG_KEY_ALLOWLIST;

const FALLBACKS: Record<string, unknown> = {
  // src/providers/LunrSearchProvider.ts
  'ngdpbase.search.provider.lunr.boost.knowledgerole': 8,
  'ngdpbase.search.provider.lunr.boost.urltokens': 3,
  'ngdpbase.search.provider.lunr.flushinterval': 300000,
  // src/parsers/MarkupParser.ts, the default config object before loadConfiguration
  'ngdpbase.markup.emoji.enabled': true,
  'ngdpbase.markup.performance.monitoring': true,
  'ngdpbase.markup.performance.alert-thresholds.parse-time': 100,
  'ngdpbase.markup.performance.alert-thresholds.cache-hit-ratio': 0.2,
  'ngdpbase.markup.performance.alert-thresholds.error-rate': 0.05,
  'ngdpbase.markup.performance.alert-thresholds.min-cache-samples': 50,
  // src/managers/RenderingManager.ts renderingConfig
  'ngdpbase.markup.performance-comparison': false,
  // src/app.ts
  'ngdpbase.logging.debug.requests': false,
  // src/parsers/handlers/WikiStyleHandler.ts
  'ngdpbase.style.predefined.custom': ''
};

describe('#1190 slice 2: search, markup, logging and style keys', () => {
  test.each(Object.entries(FALLBACKS))('%s is declared as %j and not allow-listed', (key, value) => {
    expect(shipped[key]).toEqual(value);
    expect(allowList).not.toHaveProperty(key);
  });
});

/** The keys this slice leaves unshipped. The filter, versioning and sign-in keys are triaged in their own pull requests. */
const KEPT = [
  'ngdpbase.access-control.business-hours.days',
  'ngdpbase.access-control.business-hours.end',
  'ngdpbase.access-control.business-hours.start',
  'ngdpbase.addons.page-reseed',
  'ngdpbase.asset.page-assets-index',
  'ngdpbase.audit.include-context.decision',
  'ngdpbase.audit.include-context.ip',
  'ngdpbase.audit.include-context.reason',
  'ngdpbase.audit.include-context.timestamp',
  'ngdpbase.audit.include-context.user-agent',
  'ngdpbase.audit.provider.cloud.loggroup',
  'ngdpbase.audit.provider.cloud.logstream',
  'ngdpbase.audit.provider.cloud.region',
  'ngdpbase.audit.provider.cloud.service',
  'ngdpbase.audit.read-events',
  'ngdpbase.import.runs-dir',
  'ngdpbase.interwiki.open-in-new-window',
  'ngdpbase.interwiki.sites.C2',
  'ngdpbase.interwiki.sites.JSPWiki',
  'ngdpbase.interwiki.sites.MeatBall',
  'ngdpbase.interwiki.sites.Wikipedia',
  'ngdpbase.media.index.file',
  'ngdpbase.media.thumbnail.dir'
];

describe('#1190 slice 2: a kept allow-list entry gives a reason', () => {
  test.each(KEPT)('%s', (key) => {
    const reason = allowList[key];
    expect(reason).toBeDefined();
    expect(reason.trim().length).toBeGreaterThan(20);
    expect(reason).not.toMatch(/pending triage/i);
  });
});
