/**
 * FootnotesPlugin tests
 *
 * Covers:
 * - No engine → empty string
 * - Sidecar path: empty list, with footnotes, editor form, noheader, admin delete
 * - Legacy fallback: no pageName, no PageManager, MD def format, bullet format,
 *   JSPWiki format, empty body
 *
 * @jest-environment node
 */

import FootnotesPluginModule from '../FootnotesPlugin';
import { asExecuted } from '../../test-support/plugins';

const FootnotesPlugin = asExecuted(FootnotesPluginModule);

// #1198: the plugin asks policy, not a role name. This stand-in answers as the
// shipped policies do for the roles the tests use.
// #1431 step 14: decisions are the PDP's.
const policyDecisionPoint = {
  permits: vi.fn(async (subject: { roles?: string[] } | null | undefined, action: string) => {
    const roles = subject?.roles ?? [];
    if (action === 'admin-system') return roles.includes('admin');
    if (action === 'page-edit') return roles.includes('admin') || roles.includes('editor') || roles.includes('contributor');
    return false;
  })
};
const makeEngine = (overrides: Record<string, unknown> = {}) => ({
  getManager: vi.fn((name: string) => overrides[name] ?? (name === 'PolicyDecisionPoint' ? policyDecisionPoint : null))
});

const makeFootnoteManager = (footnotes: unknown[] = []) => ({
  isEnabled: () => true,
  // #1951: footnotes are on for the page unless a test turns them off.
  isAllowedOn: vi.fn().mockResolvedValue(true),
  getFootnotes: vi.fn().mockResolvedValue(footnotes),
  // #2041: "is it mine" is the manager's answer; here, by username as the fixtures store it.
  isCreator: vi.fn(async (f: { createdBy: string }, ctx: { username?: string }) => f.createdBy === ctx.username)
});

describe('FootnotesPlugin', () => {
  describe('metadata', () => {
    test('has correct name, version and execute function', () => {
      expect(FootnotesPlugin.name).toBe('FootnotesPlugin');
      expect(FootnotesPlugin.version).toBe('2.0.0');
      expect(typeof FootnotesPlugin.execute).toBe('function');
    });
  });

  describe('execute() — no engine', () => {
    test('returns empty string when engine is null', async () => {
      const result = await FootnotesPlugin.execute({ engine: null }, {});
      expect(result).toBe('');
    });
  });

  describe('execute() — sidecar path', () => {
    test('renders "No footnotes" when sidecar is empty', async () => {
      const fm = makeFootnoteManager([]);
      const context = {
        engine: makeEngine({ FootnoteManager: fm }),
        pageName: 'TestPage',
        pageMetadata: { uuid: 'abc-123' },
        userContext: { isAuthenticated: false }
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('No footnotes on this page');
      expect(result).toContain('page-footnotes');
      expect(result).toContain('<h2>Footnotes</h2>');
    });

    test('renders footnote list from sidecar', async () => {
      const footnotes = [
        { id: '1', display: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Test', note: '', createdBy: 'alice' }
      ];
      const fm = makeFootnoteManager(footnotes);
      const context = {
        engine: makeEngine({ FootnoteManager: fm }),
        pageName: 'TestPage',
        pageMetadata: { uuid: 'abc-123' },
        userContext: { isAuthenticated: false }
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('Wikipedia');
      expect(result).toContain('footnote-list');
      expect(result).toContain('https://en.wikipedia.org/wiki/Test');
    });

    test('renders edit form for editor role', async () => {
      const fm = makeFootnoteManager([]);
      const context = {
        engine: makeEngine({ FootnoteManager: fm }),
        pageName: 'TestPage',
        pageMetadata: { uuid: 'abc-123' },
        userContext: { isAuthenticated: true, username: 'alice', roles: ['editor'] }
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('footnote-add-form');
    });

    test('renders edit form for contributor role', async () => {
      const fm = makeFootnoteManager([]);
      const context = {
        engine: makeEngine({ FootnoteManager: fm }),
        pageName: 'TestPage',
        pageMetadata: { uuid: 'abc-123' },
        userContext: { isAuthenticated: true, username: 'bob', roles: ['contributor'] }
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('footnote-add-form');
    });

    // #1733: the CRUD script is a static file, public/js/footnotes-crud.js. Its
    // #709 (csrfFetch for state-changing requests) and #1839 (every request
    // names the page) behaviour is pinned against that file in
    // src/__tests__/footnotesCrud.test.ts. The plugin writes the tag and the data.
    test('writes one script tag for the static file and no inline script body (#1733)', async () => {
      const fm = makeFootnoteManager([]);
      const context = {
        engine: makeEngine({ FootnoteManager: fm }),
        pageName: 'TestPage',
        pageMetadata: { uuid: 'abc-123' },
        userContext: { isAuthenticated: true, username: 'alice', roles: ['editor'] }
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result.match(/<script/gi)).toHaveLength(1);
      expect(result).toMatch(/<script src="\/js\/footnotes-crud\.js"><\/script>/);
      expect(result).not.toContain('csrfFetch');
      expect(result).not.toContain('refreshList');
    });

    test('no editor, no script tag (#1733)', async () => {
      const fm = makeFootnoteManager([]);
      const context = {
        engine: makeEngine({ FootnoteManager: fm }),
        pageName: 'TestPage',
        pageMetadata: { uuid: 'abc-123' },
        userContext: { isAuthenticated: false, username: 'anon', roles: [] }
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).not.toContain('<script');
    });

    // #1839: a vault page's footnotes are in its vault, found by its name:
    // the render reads them by name and the host carries the name for every
    // request the static script makes (#1733).
    test('a vault page: footnotes are read by its name, and the host carries the name escaped', async () => {
      const fm = makeFootnoteManager([]);
      const reader = { isAuthenticated: true, username: 'molly', roles: ['editor'] };
      const context = {
        engine: makeEngine({ FootnoteManager: fm }),
        pageName: 'vaults/molly/phr/Lab </script> Results',
        pageMetadata: { uuid: 'abc-123' },
        userContext: reader
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(fm.getFootnotes).toHaveBeenCalledWith({ name: 'vaults/molly/phr/Lab </script> Results', uuid: 'abc-123' }, reader);
      expect(result).toContain('data-page-uuid="abc-123"');
      expect(result).toContain('data-footnote-page="vaults/molly/phr/Lab &lt;/script&gt; Results"');
      // The name is data on the host, never script text: one tag, and no closing tag inside it.
      expect(result.match(/<\/script>/g)).toHaveLength(1);
    });

    test('a page name with quotes cannot break out of the attribute (#1733)', async () => {
      const fm = makeFootnoteManager([]);
      const context = {
        engine: makeEngine({ FootnoteManager: fm }),
        pageName: 'A" onmouseover="x()" b=\'c\'',
        pageMetadata: { uuid: 'abc-123' },
        userContext: { isAuthenticated: true, username: 'alice', roles: ['editor'] }
      };
      const result = await FootnotesPlugin.execute(context, {});
      const host = /<div id="footnote-list-host"[^>]*>/.exec(result)?.[0] ?? '';
      expect(host).toContain('data-footnote-page="A&quot; onmouseover=&quot;x()&quot; b=&#039;c&#039;"');
      expect(host.match(/"/g)).toHaveLength(6); // id, uuid, page: three pairs, no stray quote
    });

    test('a vault that cannot be opened renders nothing rather than failing the page', async () => {
      const fm = makeFootnoteManager([]);
      fm.getFootnotes.mockRejectedValueOnce(new Error('locked'));
      const context = {
        engine: makeEngine({ FootnoteManager: fm }),
        pageName: 'vaults/molly/phr/Lab Results',
        pageMetadata: { uuid: 'abc-123' },
        userContext: { isAuthenticated: true, username: 'molly', roles: ['editor'] }
      };
      expect(await FootnotesPlugin.execute(context, {})).toBe('');
    });

    test('noheader=true suppresses h2 heading', async () => {
      const fm = makeFootnoteManager([]);
      const context = {
        engine: makeEngine({ FootnoteManager: fm }),
        pageName: 'TestPage',
        pageMetadata: { uuid: 'abc-123' },
        userContext: {}
      };
      const result = await FootnotesPlugin.execute(context, { noheader: 'true' });
      expect(result).not.toContain('<h2>Footnotes</h2>');
      expect(result).toContain('page-footnotes');
    });

    test('admin can delete any footnote', async () => {
      const footnotes = [
        { id: '1', display: 'Source', url: 'https://example.com', note: '', createdBy: 'otheruser' }
      ];
      const fm = makeFootnoteManager(footnotes);
      const context = {
        engine: makeEngine({ FootnoteManager: fm }),
        pageName: 'TestPage',
        pageMetadata: { uuid: 'abc-123' },
        userContext: { isAuthenticated: true, username: 'admin', roles: ['admin'] }
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('footnote-delete-btn');
    });

    test('owner can delete their own footnote', async () => {
      const footnotes = [
        { id: '2', display: 'Mine', url: 'https://example.com', note: '', createdBy: 'alice' }
      ];
      const fm = makeFootnoteManager(footnotes);
      const context = {
        engine: makeEngine({ FootnoteManager: fm }),
        pageName: 'TestPage',
        pageMetadata: { uuid: 'abc-123' },
        userContext: { isAuthenticated: true, username: 'alice', roles: ['editor'] }
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('footnote-delete-btn');
    });

    test('footnote without url shows display text only', async () => {
      const footnotes = [
        { id: '3', display: 'Plain note', url: '', note: 'a note', createdBy: 'alice' }
      ];
      const fm = makeFootnoteManager(footnotes);
      const context = {
        engine: makeEngine({ FootnoteManager: fm }),
        pageName: 'TestPage',
        pageMetadata: { uuid: 'abc-123' },
        userContext: { isAuthenticated: false }
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('Plain note');
      expect(result).toContain('footnote-note');
    });

    test('renders CRUD script for editor', async () => {
      const footnotes = [
        { id: '1', display: 'Test', url: 'https://example.com', note: '', createdBy: 'alice' }
      ];
      const fm = makeFootnoteManager(footnotes);
      const context = {
        engine: makeEngine({ FootnoteManager: fm }),
        pageName: 'TestPage',
        pageMetadata: { uuid: 'uuid-999' },
        userContext: { isAuthenticated: true, username: 'alice', roles: ['editor'] }
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('<script src="/js/footnotes-crud.js"></script>');
      expect(result).toContain('data-page-uuid="uuid-999"');
    });
  });

  // #1951: footnotes turned off for the page stay readable where the page's
  // own content lists them, without the controls the manager would refuse.
  describe('execute() — a page whose footnotes are off (#1951)', () => {
    test('lists the kept footnotes, with no add form and no edit or delete buttons', async () => {
      const fm = makeFootnoteManager([{ id: '1', display: 'Kept', url: 'https://example.com', note: '', createdBy: 'alice' }]);
      fm.isAllowedOn.mockResolvedValue(false);
      const context = {
        engine: makeEngine({ FootnoteManager: fm }),
        pageName: 'TestPage',
        pageMetadata: { uuid: 'abc-123', footnotes: false },
        userContext: { isAuthenticated: true, username: 'alice', roles: ['admin'] }
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('Kept');
      expect(result).not.toContain('footnote-add-form');
      expect(result).not.toContain('footnote-edit-btn');
      expect(result).not.toContain('footnote-delete-btn');
    });
  });

  describe('execute() — legacy fallback', () => {
    test('returns "No footnotes" when no pageName and no pageUuid', async () => {
      const context = {
        engine: makeEngine(),
        pageName: null,
        pageMetadata: {}
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('No footnotes on this page');
    });

    test('returns empty section when PageManager not available', async () => {
      const context = {
        engine: makeEngine(),
        pageName: 'TestPage',
        pageMetadata: {}
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('page-footnotes');
      expect(result).toContain('</section>');
    });

    test('parses MD definition format [^1]: text', async () => {
      const mockPage = {
        rawContent: '[^1]: This is a rocket science footnote\n[^2]: Second reference'
      };
      const mockPageManager = { readPage: vi.fn().mockResolvedValue({ ok: true, value: mockPage }) };
      const context = {
        engine: makeEngine({ PageManager: mockPageManager }),
        pageName: 'RocketPage',
        pageMetadata: {}
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('rocket science footnote');
      expect(result).toContain('footnote-1');
      expect(result).toContain('footnote-2');
    });

    test('parses bullet format * [^1] - [Display|url]', async () => {
      const mockPage = {
        rawContent: '* [^1] - [Wikipedia|https://en.wikipedia.org/wiki/Rocket]\n* [^2] - [NASA|https://nasa.gov]'
      };
      const mockPageManager = { readPage: vi.fn().mockResolvedValue({ ok: true, value: mockPage }) };
      const context = {
        engine: makeEngine({ PageManager: mockPageManager }),
        pageName: 'TestPage',
        pageMetadata: {}
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('footnote-list');
      expect(result).toContain('https://en.wikipedia.org/wiki/Rocket');
    });

    test('parses JSPWiki format * [#1] - text', async () => {
      const mockPage = {
        rawContent: '* [#1] - Old JSPWiki style footnote'
      };
      const mockPageManager = { readPage: vi.fn().mockResolvedValue({ ok: true, value: mockPage }) };
      const context = {
        engine: makeEngine({ PageManager: mockPageManager }),
        pageName: 'LegacyPage',
        pageMetadata: {}
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('footnote-list');
      expect(result).toContain('JSPWiki style footnote');
    });

    test('returns "No footnotes" when page has no footnote definitions', async () => {
      const mockPage = { rawContent: 'Just regular content with no footnotes at all.' };
      const mockPageManager = { readPage: vi.fn().mockResolvedValue({ ok: true, value: mockPage }) };
      const context = {
        engine: makeEngine({ PageManager: mockPageManager }),
        pageName: 'EmptyPage',
        pageMetadata: {}
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('No footnotes on this page');
    });

    test('returns "No footnotes" when page is null', async () => {
      const mockPageManager = { readPage: vi.fn().mockResolvedValue({ ok: false, refusal: 'not-found' }) };
      const context = {
        engine: makeEngine({ PageManager: mockPageManager }),
        pageName: 'MissingPage',
        pageMetadata: {}
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('No footnotes on this page');
    });

    test('auto-links bare URLs in MD definition format', async () => {
      const mockPage = {
        rawContent: '[^1]: See https://example.com for details'
      };
      const mockPageManager = { readPage: vi.fn().mockResolvedValue({ ok: true, value: mockPage }) };
      const context = {
        engine: makeEngine({ PageManager: mockPageManager }),
        pageName: 'TestPage',
        pageMetadata: {}
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('<a href="https://example.com"');
    });

    test('uses interWiki sites from ConfigurationManager', async () => {
      const mockPage = {
        rawContent: '* [^1] - [Wikipedia:Rocket|Wikipedia:Rocket]'
      };
      const mockPageManager = { readPage: vi.fn().mockResolvedValue({ ok: true, value: mockPage }) };
      const mockConfigManager = {
        getProperty: vi.fn().mockReturnValue({
          Wikipedia: { url: 'https://en.wikipedia.org/wiki/%s', enabled: true }
        })
      };
      const context = {
        engine: makeEngine({ PageManager: mockPageManager, ConfigurationManager: mockConfigManager }),
        pageName: 'TestPage',
        pageMetadata: {}
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(result).toContain('footnote-list');
    });
  });

  describe('execute() — disabled/no-uuid sidecar', () => {
    test('falls through to legacy when footnoteManager disabled', async () => {
      const disabledFm = { isEnabled: () => false, getFootnotes: vi.fn() };
      const mockPage = { rawContent: '[^1]: fallback footnote' };
      const mockPageManager = { readPage: vi.fn().mockResolvedValue({ ok: true, value: mockPage }) };
      const context = {
        engine: makeEngine({ FootnoteManager: disabledFm, PageManager: mockPageManager }),
        pageName: 'TestPage',
        pageMetadata: { uuid: 'abc' }
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(disabledFm.getFootnotes).not.toHaveBeenCalled();
      expect(result).toContain('fallback footnote');
    });

    test('falls through to legacy when pageUuid absent', async () => {
      const fm = makeFootnoteManager([]);
      const mockPage = { rawContent: '[^1]: no uuid fallback' };
      const mockPageManager = { readPage: vi.fn().mockResolvedValue({ ok: true, value: mockPage }) };
      const context = {
        engine: makeEngine({ FootnoteManager: fm, PageManager: mockPageManager }),
        pageName: 'TestPage',
        pageMetadata: {}
      };
      const result = await FootnotesPlugin.execute(context, {});
      expect(fm.getFootnotes).not.toHaveBeenCalled();
      expect(result).toContain('no uuid fallback');
    });
  });
});

// #2454 S1 — the design's link rules: only http and https addresses become links.
describe('execute() — link rules (#2454 S1)', () => {
  const render = async (footnotes: unknown[], extra: Record<string, unknown> = {}) => {
    const fm = makeFootnoteManager(footnotes);
    return FootnotesPlugin.execute({
      engine: makeEngine({ FootnoteManager: fm }),
      pageName: 'TestPage',
      pageMetadata: { uuid: 'abc-123' },
      userContext: { isAuthenticated: false },
      ...extra
    }, {});
  };
  const note = (url: string) => ({ id: '1', display: 'A source', url, note: '', createdBy: 'alice' });

  test.each(['http://example.com/a', 'https://example.com/a?b=1'])('%s renders as a link that opens in a new tab', async (url) => {
    const result = await render([note(url)]);
    expect(result).toContain(`<a href="${url.replace('&', '&amp;')}" target="_blank" rel="noopener noreferrer">A source</a>`);
  });

  test.each(['javascript:alert(1)', 'data:text/html,x', 'file:///etc/hosts', 'ftp://example.com/x', 'not a link'])(
    'a stored %s shows its text with no link',
    async (url) => {
      const result = await render([note(url)]);
      expect(result).toContain('A source');
      expect(result).not.toMatch(/<a href="(javascript|data|file|ftp|not)/);
      expect(result).not.toContain('target="_blank"');
    }
  );

  test('a note with no link and a note with a link that is not allowed both show their text', async () => {
    const result = await render([
      { id: '1', display: 'Page note', url: '', note: '', createdBy: 'alice' },
      { id: '2', display: '', url: 'javascript:1', note: '', createdBy: 'alice' }
    ]);
    expect(result).toContain('Page note');
    expect(result).toContain('javascript:1');
    expect(result).not.toContain('href="javascript');
  });

  test('the Edit button still carries the stored value, so an editor can correct it', async () => {
    const result = await render([note('javascript:1')], { userContext: { isAuthenticated: true, username: 'alice', roles: ['editor'] } });
    expect(result).toContain('data-url="javascript:1"');
    expect(result).not.toContain('href="javascript');
  });

  test('the render declares the footnote topic before it reads', async () => {
    const order: string[] = [];
    const fm = makeFootnoteManager([]);
    fm.getFootnotes.mockImplementation(async () => { order.push('read'); return []; });
    const dependsOn = vi.fn((topic: string) => { order.push(`dependsOn:${topic}`); });
    await FootnotesPlugin.execute({
      engine: makeEngine({ FootnoteManager: fm }),
      pageName: 'TestPage',
      pageMetadata: { uuid: 'abc-123' },
      userContext: { isAuthenticated: false },
      dependsOn
    }, {});
    expect(dependsOn).toHaveBeenCalledWith('FootnoteManager');
    expect(order).toEqual(['dependsOn:FootnoteManager', 'read']);
  });
});

describe('execute() — the older footnote list links only http and https addresses (#2454 S1)', () => {
  const renderOlderList = async (line: string, sites: Record<string, unknown> = {}) => {
    const pageManager = { readPage: vi.fn().mockResolvedValue({ ok: true, value: { rawContent: `* [^1] - ${line}` } }) };
    const config = { getProperty: vi.fn().mockReturnValue(sites) };
    return FootnotesPlugin.execute({
      engine: makeEngine({ PageManager: pageManager, ConfigurationManager: config }),
      pageName: 'TestPage',
      pageMetadata: {}
    }, {});
  };
  const sites = {
    Good: { url: 'https://example.org/wiki/%s', enabled: true },
    Odd: { url: 'ftp://example.org/%s', enabled: true }
  };

  test('a [display|target] with an https target still links', async () => {
    const result = await renderOlderList('[Source|https://example.com/a]');
    expect(result).toContain('<a href="https://example.com/a" target="_blank" rel="noopener noreferrer">Source</a>');
  });

  test.each(['javascript:alert(1)', 'data:text/html,x', 'file:///etc/hosts', 'PageName'])(
    'a [display|target] whose target is %s shows its text with no link',
    async (target) => {
      const result = await renderOlderList(`[Source|${target}]`);
      expect(result).toContain('Source');
      expect(result).not.toContain('target="_blank"');
      expect(result).not.toContain(`href="${target}"`);
    }
  );

  test('an inter-wiki site whose address is https still links', async () => {
    const result = await renderOlderList('[Rocket|Good:Rocket]', sites);
    expect(result).toContain('<a href="https://example.org/wiki/Rocket" target="_blank" rel="noopener noreferrer">Rocket</a>');
  });

  test('an inter-wiki site whose address is not http or https shows its text with no link', async () => {
    const result = await renderOlderList('[Rocket|Odd:Rocket]', sites);
    expect(result).toContain('Rocket');
    expect(result).not.toContain('target="_blank"');
  });
});
