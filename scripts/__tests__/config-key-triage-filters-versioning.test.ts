/**
 * #1190 step 2, slice 1: the filter and page-versioning keys that code read but
 * no shipped config declared.
 *
 * Each key is declared in `config/app-default-config.json` with the value the
 * reading code falls back to. Two things are pinned:
 *
 * 1. the key is declared with that value, and is no longer allow-listed;
 * 2. the class that reads it ends in the same state whether the config manager
 *    answers from the shipped config or only returns the fallback, so declaring
 *    the key changed nothing at run time.
 */
vi.unmock('../../src/providers/VersioningFileProvider');

import fs from 'node:fs';
import path from 'node:path';
import FilterChain from '../../src/parsers/filters/FilterChain';
import SecurityFilter from '../../src/parsers/filters/SecurityFilter';
import SpamFilter from '../../src/parsers/filters/SpamFilter';
import ValidationFilter from '../../src/parsers/filters/ValidationFilter';
import VersioningFileProvider from '../../src/providers/VersioningFileProvider';
import { CONFIG_KEY_ALLOWLIST } from '../../src/utils/configKeyAllowlist';

const ROOT = path.resolve(__dirname, '..', '..');
const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/app-default-config.json'), 'utf8')) as Record<string, unknown>;
const allowList: Record<string, string> = CONFIG_KEY_ALLOWLIST;

/** The value each key's reading code falls back to, read from the code (see the file named). */
const FALLBACKS: Record<string, unknown> = {
  // src/parsers/filters/FilterChain.ts loadModularConfiguration
  'ngdpbase.filters.cache-results': true,
  'ngdpbase.filters.cache-ttl': 600,
  'ngdpbase.filters.enable-parallel-execution': false,
  'ngdpbase.filters.max-concurrent-filters': 3,
  // src/parsers/filters/SecurityFilter.ts loadModularSecurityConfiguration
  'ngdpbase.filters.security.allow-data-uris': false,
  'ngdpbase.filters.security.allow-javascript': false,
  'ngdpbase.filters.security.max-content-length': 1048576,
  // src/parsers/filters/SpamFilter.ts loadModularSpamConfiguration
  'ngdpbase.filters.spam.auto-block': false,
  'ngdpbase.filters.spam.log-spam-attempts': true,
  'ngdpbase.filters.spam.min-content-length': 10,
  // src/parsers/filters/ValidationFilter.ts loadModularValidationConfiguration
  'ngdpbase.filters.validation.fail-on-validation-error': false,
  'ngdpbase.filters.validation.log-validation-errors': true,
  'ngdpbase.filters.validation.max-line-length': 0,
  'ngdpbase.filters.validation.min-word-count': 0,
  // src/providers/VersioningFileProvider.ts loadVersioningConfig
  'ngdpbase.page.provider.versioning.maxversions': 50,
  'ngdpbase.page.provider.versioning.retentiondays': 365,
  'ngdpbase.page.provider.versioning.compression': 'gzip',
  'ngdpbase.page.provider.versioning.deltastorage': true,
  'ngdpbase.page.provider.versioning.checkpointinterval': 10,
  'ngdpbase.page.provider.versioning.cachesize': 50
};

/** A config manager that answers like `ConfigurationManager.getProperty`: the merged value, else the fallback. */
const answering = (source: Record<string, unknown>) => ({
  getProperty: (key: string, fallback: unknown = null) => source[key] ?? fallback,
  getResolvedDataPath: (_key: string, fallback: string) => fallback,
  getCustomProperty: () => undefined
});
const engineWith = (cm: unknown) => ({ getManager: (name: string) => (name === 'ConfigurationManager' ? cm : null) });

describe('#1190 slice 1: filter and versioning keys are declared with the value the code uses', () => {
  test.each(Object.entries(FALLBACKS))('%s is declared as %j and not allow-listed', (key, value) => {
    expect(shipped[key]).toEqual(value);
    expect(allowList).not.toHaveProperty(key);
  });

  test('FilterChain ends in the same state from the shipped config as from its fallbacks', () => {
    const build = (source: Record<string, unknown>): unknown => {
      const chain = new FilterChain(engineWith(answering(source)) as never);
      chain.loadModularConfiguration();
      return chain.config;
    };
    expect(build(shipped)).toEqual(build({}));
  });

  test('SecurityFilter ends in the same state from the shipped config as from its fallbacks', () => {
    const build = (source: Record<string, unknown>): unknown => {
      const filter = new SecurityFilter();
      filter.loadModularSecurityConfiguration({ engine: engineWith(answering(source)) } as never);
      return filter.securityConfig;
    };
    const fromShipped = build(shipped) as Record<string, unknown>;
    // The shipped config also declares the keys that were already read; compare only the three this slice declares.
    const fromFallback = build({}) as Record<string, unknown>;
    for (const field of ['allowJavaScript', 'allowDataURIs', 'maxContentLength']) {
      expect(fromShipped[field]).toEqual(fromFallback[field]);
    }
  });

  test('SpamFilter ends in the same state from the shipped config as from its fallbacks', () => {
    const build = (source: Record<string, unknown>): Record<string, unknown> => {
      const filter = new SpamFilter();
      filter.loadModularSpamConfiguration({ engine: engineWith(answering(source)) } as never);
      return filter.spamConfig as unknown as Record<string, unknown>;
    };
    const fromShipped = build(shipped);
    const fromFallback = build({});
    for (const field of ['minContentLength', 'autoBlock', 'logSpamAttempts']) {
      expect(fromShipped[field]).toEqual(fromFallback[field]);
    }
  });

  test('ValidationFilter ends in the same state from the shipped config as from its fallbacks', () => {
    const build = (source: Record<string, unknown>): Record<string, unknown> => {
      const filter = new ValidationFilter();
      filter.loadModularValidationConfiguration({ engine: engineWith(answering(source)) } as never);
      return filter.validationConfig as unknown as Record<string, unknown>;
    };
    const fromShipped = build(shipped);
    const fromFallback = build({});
    for (const field of ['failOnValidationError', 'logValidationErrors', 'minWordCount', 'maxLineLength']) {
      expect(fromShipped[field]).toEqual(fromFallback[field]);
    }
  });

  test('VersioningFileProvider ends in the same state from the shipped config as from its fallbacks', async () => {
    const build = async (source: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const provider = Object.create(VersioningFileProvider.prototype) as Record<string, unknown> & {
        loadVersioningConfig: (cm: unknown) => Promise<void>;
      };
      await provider.loadVersioningConfig(answering(source));
      const { maxVersions, retentionDays, compressionEnabled, deltaStorageEnabled, checkpointInterval, versionCacheSize } = provider;
      return { maxVersions, retentionDays, compressionEnabled, deltaStorageEnabled, checkpointInterval, versionCacheSize };
    };
    expect(await build(shipped)).toEqual(await build({}));
  });
});
