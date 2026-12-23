/**
 * InterWikiLinkHandler reads its sites only by asking ConfigurationManager (#1190).
 * The handler used to open config/interwiki.json from disk first, and its
 * fallback read key names the config does not declare.
 *
 * @jest-environment node
 */

const fsRead = vi.hoisted(() => vi.fn());

vi.mock('fs/promises', () => {
  const api = { readFile: fsRead, access: fsRead, stat: fsRead };
  return { ...api, default: api };
});
vi.mock('fs-extra', () => {
  const api = { readFile: fsRead, readJson: fsRead, pathExists: fsRead, readFileSync: fsRead, existsSync: fsRead };
  return { ...api, default: api };
});

import InterWikiLinkHandler from '../InterWikiLinkHandler';

const ctx = { pageName: 'TestPage', engine: { getManager: vi.fn(() => null) } };

function engineWith(props: Record<string, unknown>) {
  const configManager = { getProperty: vi.fn((key: string, dv?: unknown) => (key in props ? props[key] : dv)) };
  return { getManager: vi.fn((name: string) => (name === 'ConfigurationManager' ? configManager : null)) };
}

async function initWith(props: Record<string, unknown>): Promise<InterWikiLinkHandler> {
  const handler = new InterWikiLinkHandler();
  await (handler as unknown as { onInitialize: (c: unknown) => Promise<void> }).onInitialize({ engine: engineWith(props) });
  return handler;
}

describe('InterWikiLinkHandler: configuration comes only from ConfigurationManager (#1190)', () => {
  beforeEach(() => {
    fsRead.mockReset();
    fsRead.mockRejectedValue(new Error('the handler must not read a file'));
  });

  test('a site set in ngdpbase.interwiki.sites reaches the handler', async () => {
    const handler = await initWith({
      'ngdpbase.interwiki.sites': {
        Foo: { url: 'https://foo.example.org/wiki/%s', description: 'Foo wiki', enabled: true }
      }
    });
    const result = await handler.process('[Foo:Bar]', ctx);
    expect(result).toContain('href="https://foo.example.org/wiki/Bar"');
  });

  test('a site with enabled false is not loaded', async () => {
    const handler = await initWith({
      'ngdpbase.interwiki.sites': {
        Off: { url: 'https://off.example.org/%s', enabled: false },
        On: { url: 'https://on.example.org/%s' }
      }
    });
    expect(await handler.process('[Off:Page]', ctx)).toContain('InterWiki Error');
    expect(await handler.process('[On:Page]', ctx)).toContain('href="https://on.example.org/Page"');
  });

  test('ngdpbase.interwiki.options.openInNewWindow false is the default for a site that sets none', async () => {
    const handler = await initWith({
      'ngdpbase.interwiki.options': { openInNewWindow: false },
      'ngdpbase.interwiki.sites': { Foo: { url: 'https://foo.example.org/%s' } }
    });
    expect(await handler.process('[Foo:Bar]', ctx)).not.toContain('target="_blank"');
  });

  test('ngdpbase.interwiki.options.addIconIndicator false is honoured', async () => {
    const withIcon = await initWith({
      'ngdpbase.interwiki.sites': { Foo: { url: 'https://foo.example.org/%s', icon: 'foo.png' } }
    });
    const withoutIcon = await initWith({
      'ngdpbase.interwiki.options': { addIconIndicator: false },
      'ngdpbase.interwiki.sites': { Foo: { url: 'https://foo.example.org/%s', icon: 'foo.png' } }
    });
    const a = await withIcon.process('[Foo:Bar]', ctx);
    const b = await withoutIcon.process('[Foo:Bar]', ctx);
    expect(a).toContain('class="interwiki-icon"');
    expect(b).not.toContain('interwiki-icon');
  });

  test('opens no file, whatever the configuration holds', async () => {
    await initWith({ 'ngdpbase.interwiki.sites': { Foo: { url: 'https://foo.example.org/%s' } } });
    await initWith({});
    expect(fsRead).not.toHaveBeenCalled();
  });

  test('with no ConfigurationManager the built-in sites load', async () => {
    const handler = new InterWikiLinkHandler();
    await (handler as unknown as { onInitialize: (c: unknown) => Promise<void> }).onInitialize({ engine: { getManager: () => null } });
    expect(await handler.process('[Wikipedia:Linux]', ctx)).toContain('en.wikipedia.org/wiki/Linux');
  });
});
