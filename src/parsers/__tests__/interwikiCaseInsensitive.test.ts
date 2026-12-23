/**
 * InterWiki prefixes match case-insensitively (#2950).
 *
 * `ngdpbase.interwiki.options.caseSensitive` ships as `false` and the
 * InterWikiLinks page promises that `geo:`, `Geo:` and `GEO:` all resolve. Only
 * `geo` is configured in lowercase, so that promise held by accident: a site
 * configured with capitals (`Wikipedia`, `RFC`, `JSPWiki`) resolved only when
 * typed exactly as configured or entirely in lowercase, and any other casing
 * rendered as a red link to a page that does not exist.
 *
 * These run the SHIPPED sites through the real MarkupParser pipeline, then the
 * other places that look a site up: LinkParser and the legacy footnote list.
 *
 * @jest-environment node
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs-extra';
import path from 'path';
import { fileURLToPath } from 'url';
import MarkupParser from '../MarkupParser';
import { LinkParser } from '../LinkParser.js';
import FootnotesPluginModule from '../../plugins/FootnotesPlugin';
import { asExecuted } from '../../test-support/plugins';

const FootnotesPlugin = asExecuted(FootnotesPluginModule);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const shipped = fs.readJsonSync(path.join(__dirname, '../../../config/app-default-config.json')) as Record<string, unknown>;
const sites = shipped['ngdpbase.interwiki.sites'] as Record<string, { url: string }>;

const WIKIPEDIA_JIM = 'https://en.wikipedia.org/wiki/Jim';
const RFC_2396 = 'https://www.rfc-editor.org/rfc/rfc2396';
const JSPWIKI_PLUGIN = 'https://jspwiki-wiki.apache.org/Wiki.jsp?page=Plugin';
const GEO_VOLCANOES = 'https://geohazardwatch.com/view/Volcanoes';

/** A ConfigurationManager answering from the shipped config, with `caseSensitive` set per test. */
function makeEngine(caseSensitive: boolean) {
  const overrides: Record<string, unknown> = {
    'ngdpbase.markup.enabled': true,
    'ngdpbase.markup.caching': false,
    'ngdpbase.markup.handlers.plugin.enabled': false,
    'ngdpbase.markup.handlers.wikitag.enabled': false,
    'ngdpbase.markup.handlers.form.enabled': false,
    'ngdpbase.markup.handlers.interwiki.enabled': false,
    'ngdpbase.markup.handlers.linkparser.enabled': true,
    'ngdpbase.filters.enabled': true,
    'ngdpbase.filters.security.enabled': false,
    'ngdpbase.filters.spam.enabled': false,
    'ngdpbase.filters.validation.enabled': false,
    'ngdpbase.interwiki.options': { ...(shipped['ngdpbase.interwiki.options'] as object), caseSensitive }
  };
  const config = {
    getProperty: (key: string, defaultValue: unknown) => overrides[key] ?? shipped[key] ?? defaultValue,
    isInitialized: () => true
  };
  const managers = new Map<string, unknown>([
    ['ConfigurationManager', config],
    ['CacheManager', { isInitialized: () => true, region: () => ({ get: async () => null, set: async () => {} }) }],
    ['PageManager', { getAllPages: async () => ['HomePage'] }],
    ['RenderingManager', { converter: { makeHtml: (s: string) => s } }]
  ]);
  return { getManager: (name: string) => managers.get(name) ?? null };
}

/** The first anchor's href in rendered HTML, or '' when there is none. */
function hrefOf(html: string): string {
  return html.match(/href="([^"]*)"/)?.[1]?.replace(/&amp;/g, '&') ?? '';
}

describe('InterWiki prefix casing through the MarkupParser pipeline (#2950)', () => {
  let parser: MarkupParser;

  beforeEach(async () => {
    parser = new MarkupParser(makeEngine(false));
    await parser.initialize();
  });

  afterEach(async () => {
    await parser.shutdown();
  });

  const render = (markup: string) => parser.parse(markup, { pageName: 'TestPage' });

  it.each([
    ['[Wikipedia:Jim]', WIKIPEDIA_JIM],
    ['[wikipedia:Jim]', WIKIPEDIA_JIM],
    ['[WIKIPEDIA:Jim]', WIKIPEDIA_JIM],
    ['[RFC:2396]', RFC_2396],
    ['[rfc:2396]', RFC_2396],
    ['[Rfc:2396]', RFC_2396],
    ['[JSPWiki:Plugin]', JSPWIKI_PLUGIN],
    ['[jspwiki:Plugin]', JSPWIKI_PLUGIN]
  ])('%s links to the configured site', async (markup, href) => {
    const html = await render(markup);
    expect(html).toContain('interwiki-link');
    expect(hrefOf(html)).toBe(href);
    expect(html).not.toContain('redlink');
  });

  it('keeps the display text of [Text|wikipedia:Jim]', async () => {
    const html = await render('[Text|wikipedia:Jim]');
    expect(html).toContain('interwiki-link');
    expect(hrefOf(html)).toBe(WIKIPEDIA_JIM);
    expect(html).toContain('>Text</a>');
  });

  it.each(['[geo:Volcanoes]', '[Geo:Volcanoes]', '[GEO:Volcanoes]'])(
    '%s still resolves, as the lowercase site it always matched',
    async (markup) => {
      const html = await render(markup);
      expect(html).toContain('interwiki-link');
      expect(hrefOf(html)).toBe(GEO_VOLCANOES);
    }
  );

  it('renders an unknown prefix as a red link, not an InterWiki link', async () => {
    const html = await render('[nosuchsite:X]');
    expect(html).not.toContain('interwiki-link');
    expect(html).toContain('redlink');
  });
});

describe('caseSensitive: true means exact match only (#2950)', () => {
  let parser: MarkupParser;

  beforeEach(async () => {
    parser = new MarkupParser(makeEngine(true));
    await parser.initialize();
  });

  afterEach(async () => {
    await parser.shutdown();
  });

  it('resolves [Wikipedia:Jim] but not [wikipedia:Jim]', async () => {
    const exact = await parser.parse('[Wikipedia:Jim]', { pageName: 'TestPage' });
    expect(hrefOf(exact)).toBe(WIKIPEDIA_JIM);

    const lower = await parser.parse('[wikipedia:Jim]', { pageName: 'TestPage' });
    expect(lower).not.toContain('interwiki-link');
    expect(lower).toContain('redlink');
  });
});

describe('LinkParser.parseLinks() matches prefixes case-insensitively (#2950)', () => {
  let linkParser: LinkParser;

  beforeEach(() => {
    linkParser = new LinkParser();
    linkParser.setInterWikiSites(sites);
  });

  it.each([
    ['[wikipedia:Jim]', WIKIPEDIA_JIM],
    ['[WIKIPEDIA:Jim]', WIKIPEDIA_JIM],
    ['[Wikipedia:Jim]', WIKIPEDIA_JIM],
    ['[rfc:2396]', RFC_2396],
    ['[jspwiki:Plugin]', JSPWIKI_PLUGIN],
    ['[GEO:Volcanoes]', GEO_VOLCANOES]
  ])('%s links to the configured site', (markup, href) => {
    expect(hrefOf(linkParser.parseLinks(markup, {}))).toBe(href);
  });

  it('leaves an unknown prefix as plain text', () => {
    expect(linkParser.parseLinks('[nosuchsite:X]', {})).toBe('[nosuchsite:X]');
  });

  it('prefers the exact name, then the first in configuration order, when two names differ only by case', () => {
    linkParser.setInterWikiSites({
      Foo: { url: 'https://first.example/%s' },
      FOO: { url: 'https://second.example/%s' }
    });
    expect(hrefOf(linkParser.parseLinks('[FOO:x]', {}))).toBe('https://second.example/x');
    expect(hrefOf(linkParser.parseLinks('[foo:x]', {}))).toBe('https://first.example/x');
  });

  it('with caseSensitive true, resolves only the exact name', () => {
    linkParser.setInterWikiCaseSensitive(true);
    expect(hrefOf(linkParser.parseLinks('[Wikipedia:Jim]', {}))).toBe(WIKIPEDIA_JIM);
    expect(linkParser.parseLinks('[wikipedia:Jim]', {})).toBe('[wikipedia:Jim]');
  });
});

describe('a legacy footnote link matches prefixes case-insensitively (#2950)', () => {
  const renderFootnote = async (line: string, caseSensitive = false) => {
    const pageManager = { readPage: vi.fn().mockResolvedValue({ ok: true, value: { rawContent: `* [^1] - ${line}` } }) };
    const config = {
      getProperty: vi.fn((key: string, fallback: unknown) =>
        key === 'ngdpbase.interwiki.sites' ? sites
          : key === 'ngdpbase.interwiki.options' ? { caseSensitive }
            : fallback)
    };
    const managers: Record<string, unknown> = { PageManager: pageManager, ConfigurationManager: config };
    return FootnotesPlugin.execute({
      engine: { getManager: (name: string) => managers[name] ?? null },
      pageName: 'TestPage',
      pageMetadata: {}
    }, {});
  };

  it.each(['wikipedia', 'WIKIPEDIA', 'Wikipedia'])('[Jim|%s:Jim] links to Wikipedia', async (prefix) => {
    const html = await renderFootnote(`[Jim|${prefix}:Jim]`);
    expect(html).toContain(`<a href="${WIKIPEDIA_JIM}"`);
  });

  it('with caseSensitive true, [Jim|wikipedia:Jim] is not an InterWiki link', async () => {
    const html = await renderFootnote('[Jim|wikipedia:Jim]', true);
    expect(html).not.toContain(WIKIPEDIA_JIM);
  });
});
