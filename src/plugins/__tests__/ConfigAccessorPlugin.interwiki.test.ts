/**
 * #2949: [{ConfigAccessor type='interwiki'}] lists the InterWiki sites, so a page
 * (SystemInfo's "Intersite References") shows them without a hand-typed list.
 * The data is `ngdpbase.interwiki.sites`; the plugin only renders it, escaped,
 * through the same sensitive-value filter the other views use.
 */
import ConfigAccessorPluginModule from '../ConfigAccessorPlugin';
import { asExecuted } from '../../test-support/plugins';

const ConfigAccessorPlugin = asExecuted(ConfigAccessorPluginModule);

type Site = Record<string, unknown>;

const site = (name: string, more: Site = {}): Site => ({
  url: `https://${name.toLowerCase()}.example/%s`, description: `${name} description`,
  icon: `${name}.png`, enabled: true, openInNewWindow: true, ...more
});

const DEFAULT_SITES: Record<string, Site> = {
  Wikipedia: site('Wikipedia'),
  JSPWiki: site('JSPWiki'),
  GVP: site('GVP'),
  'GVP-COUNTRY': site('GVP-COUNTRY'),
  geo: site('geo'),
  grok: site('grok'),
  RFC: site('RFC')
};
const NAMES = ['Wikipedia', 'JSPWiki', 'GVP', 'GVP-COUNTRY', 'geo', 'grok', 'RFC'];

function render(opts: Record<string, unknown> = {}, config: Record<string, unknown> = {}) {
  const props: Record<string, unknown> = { 'ngdpbase.interwiki.enabled': true, 'ngdpbase.interwiki.sites': DEFAULT_SITES, ...config };
  const managers: Record<string, unknown> = {
    ConfigurationManager: {
      getProperty: (k: string, d?: unknown) => (k in props ? props[k] : d),
      getAllProperties: () => props
    },
    PolicyDecisionPoint: { permits: () => Promise.resolve(false) }
  };
  const context = {
    engine: { getManager: (n: string) => managers[n] ?? null },
    userContext: { username: 'alice', roles: ['reader'], isAuthenticated: true },
    pageName: 'SystemInfo'
  } as never;
  return ConfigAccessorPlugin.execute(context, { type: 'interwiki', ...opts });
}

describe("ConfigAccessor type='interwiki' (#2949)", () => {
  test('lists every site with its description and URL pattern, in configured order', async () => {
    const html = await render();
    const names = [...html.matchAll(/<td[^>]*data-interwiki="([^"]+)"/g)].map((m) => m[1]);
    expect(names).toEqual(NAMES);
    expect(html).toContain('Wikipedia description');
    expect(html).toContain('https://wikipedia.example/%s');
  });

  test('skips a site with enabled: false', async () => {
    const html = await render({}, { 'ngdpbase.interwiki.sites': { ...DEFAULT_SITES, grok: site('grok', { enabled: false }) } });
    expect(html).not.toContain('grok description');
    expect(html).toContain('RFC description');
  });

  test('valueonly gives the bare names, one per line', async () => {
    const html = await render({ valueonly: 'true' });
    expect(html).not.toContain('<table');
    expect(html).not.toContain('description');
    expect(html).toBe(`<span class="config-values">${NAMES.map((n) => `${n}<br>\n`).join('')}</span>`);
  });

  test("valueonly with before='* ' gives a bulleted list", async () => {
    const html = await render({ valueonly: 'true', before: '* ' });
    expect(html).toContain('* Wikipedia<br>\n* JSPWiki<br>\n');
    expect(html).toContain('* RFC<br>\n');
  });

  test('valueonly honours after, and skips disabled sites', async () => {
    const html = await render({ valueonly: 'true', after: ', ' }, { 'ngdpbase.interwiki.sites': { A: site('A'), B: site('B', { enabled: false }), C: site('C') } });
    expect(html).toBe('<span class="config-values">A, C, </span>');
  });

  test('no sites: a muted line, and an empty string for valueonly', async () => {
    const none = { 'ngdpbase.interwiki.sites': {} };
    expect(await render({}, none)).toBe('<p class="text-muted">No InterWiki sites configured</p>');
    expect(await render({ valueonly: 'true' }, none)).toBe('');
  });

  test('interwiki switched off: the same muted line', async () => {
    expect(await render({}, { 'ngdpbase.interwiki.enabled': false })).toContain('No InterWiki sites configured');
    expect(await render({ valueonly: 'true' }, { 'ngdpbase.interwiki.enabled': false })).toBe('');
  });

  test('only sites that are all disabled: the same muted line', async () => {
    const html = await render({}, { 'ngdpbase.interwiki.sites': { A: site('A', { enabled: false }) } });
    expect(html).toContain('No InterWiki sites configured');
  });

  test('escapes names, descriptions and URLs, in the table and in valueonly', async () => {
    const evil = { 'x"><script>': site('x', { description: '<img onerror=1>', url: 'https://a/?q=<b>&z=%s' }) };
    const table = await render({}, { 'ngdpbase.interwiki.sites': evil });
    expect(table).not.toContain('<script>');
    expect(table).not.toContain('<img onerror=1>');
    expect(table).not.toContain('<b>');
    expect(table).toContain('&lt;img onerror=1&gt;');
    const bare = await render({ valueonly: 'true' }, { 'ngdpbase.interwiki.sites': evil });
    expect(bare).not.toContain('<script>');
    expect(bare).toContain('&lt;script&gt;');
  });

  test('a secret-looking field inside a site is not shown', async () => {
    const html = await render({}, { 'ngdpbase.interwiki.sites': { A: { ...site('A'), api_key: 'hunter2-top-secret' } } });
    expect(html).not.toContain('hunter2-top-secret');
  });

  test('the type name is case-insensitive', async () => {
    expect(await render({ type: 'InterWiki' })).toContain('Wikipedia description');
  });
});
