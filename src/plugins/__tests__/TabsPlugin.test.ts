/**
 * TabsPlugin tests
 *
 * Covers:
 * - Empty/null body → ''
 * - Single tab rendering
 * - Multiple tabs with active first
 * - Style variants: tabs (default), pills, underline
 * - Persist on/off: wrapper attributes and the static script tag, no inline body (#1733)
 * - No engine graceful degradation
 *
 * @jest-environment node
 */

import TabsPlugin from '../TabsPlugin';

const makeConfigManager = (style = 'tabs', persist = true) => ({
  getProperty: vi.fn((key: string, def: unknown) => {
    if (key === 'ngdpbase.tab.style') return style;
    if (key === 'ngdpbase.tab.persist') return persist;
    return def;
  })
});

const makeEngine = (configManager: unknown = null) => ({
  getManager: vi.fn((name: string) => name === 'ConfigurationManager' ? configManager : null)
});

describe('TabsPlugin', () => {
  describe('metadata', () => {
    test('has correct name, version and execute function', () => {
      expect(TabsPlugin.name).toBe('TabsPlugin');
      expect(TabsPlugin.version).toBe('1.0.0');
      expect(typeof TabsPlugin.execute).toBe('function');
    });
  });

  describe('empty/null body', () => {
    test('returns empty string for empty body', async () => {
      const result = await TabsPlugin.execute({ bodyContent: '' }, {});
      expect(result).toBe('');
    });

    test('returns empty string for null body', async () => {
      const result = await TabsPlugin.execute({ bodyContent: null }, {});
      expect(result).toBe('');
    });

    test('returns empty string when no tab blocks found', async () => {
      const result = await TabsPlugin.execute({ bodyContent: 'Just regular text here' }, {});
      expect(result).toBe('');
    });
  });

  describe('single tab', () => {
    test('renders one tab and pane', async () => {
      const body = "[{Tab name='Overview'}]Some content here[{/Tab}]";
      const result = await TabsPlugin.execute({ bodyContent: body, pageName: 'TestPage' }, {});
      expect(result).toContain('Overview');
      expect(result).toContain('Some content here');
      expect(result).toContain('ngdp-tabs');
      expect(result).toContain('nav-tabs');
    });

    test('first tab is active', async () => {
      const body = "[{Tab name='First'}]Content[{/Tab}]";
      const result = await TabsPlugin.execute({ bodyContent: body }, {});
      expect(result).toContain('class="nav-link active"');
      expect(result).toContain('class="tab-pane fade show active"');
    });
  });

  describe('multiple tabs', () => {
    test('renders all tab buttons and panes', async () => {
      const body = "[{Tab name='Alpha'}]Content A[{/Tab}][{Tab name='Beta'}]Content B[{/Tab}][{Tab name='Gamma'}]Content C[{/Tab}]";
      const result = await TabsPlugin.execute({ bodyContent: body, pageName: 'MultiPage', engine: makeEngine() }, {});
      expect(result).toContain('Alpha');
      expect(result).toContain('Beta');
      expect(result).toContain('Gamma');
      expect(result).toContain('Content A');
      expect(result).toContain('Content B');
      expect(result).toContain('Content C');
    });

    test('only first tab has active class', async () => {
      const body = "[{Tab name='Tab1'}]C1[{/Tab}][{Tab name='Tab2'}]C2[{/Tab}]";
      const result = await TabsPlugin.execute({ bodyContent: body }, {});
      const activeCount = (result.match(/class="nav-link active"/g) ?? []).length;
      expect(activeCount).toBe(1);
    });

    test('tab names are slugified for IDs', async () => {
      const body = "[{Tab name='My Great Tab'}]Content[{/Tab}]";
      const result = await TabsPlugin.execute({ bodyContent: body }, {});
      expect(result).toContain('my-great-tab');
    });
  });

  describe('style variants', () => {
    test('uses nav-tabs by default', async () => {
      const body = "[{Tab name='A'}]Content[{/Tab}]";
      const result = await TabsPlugin.execute({ bodyContent: body, engine: makeEngine(makeConfigManager('tabs')) }, {});
      expect(result).toContain('nav-tabs');
    });

    test('uses nav-pills for pills style', async () => {
      const body = "[{Tab name='A'}]Content[{/Tab}]";
      const result = await TabsPlugin.execute({ bodyContent: body, engine: makeEngine(makeConfigManager('pills')) }, {});
      expect(result).toContain('nav-pills');
      expect(result).not.toContain('nav-tabs');
    });

    test('uses nav-underline for underline style', async () => {
      const body = "[{Tab name='A'}]Content[{/Tab}]";
      const result = await TabsPlugin.execute({ bodyContent: body, engine: makeEngine(makeConfigManager('underline')) }, {});
      expect(result).toContain('nav-underline');
    });

    test('defaults to nav-tabs when engine is null', async () => {
      const body = "[{Tab name='A'}]Content[{/Tab}]";
      const result = await TabsPlugin.execute({ bodyContent: body, engine: null }, {});
      expect(result).toContain('nav-tabs');
    });
  });

  describe('persist script', () => {
    const body = "[{Tab name='A'}]Content[{/Tab}]";
    const render = (persist: boolean, pageName = 'P') =>
      TabsPlugin.execute({ bodyContent: body, engine: makeEngine(makeConfigManager('tabs', persist)), pageName }, {});

    test('persist=true writes no script body, only the static file and the wrapper\'s attributes (#1733)', async () => {
      const result = await render(true);
      expect(result).not.toContain('localStorage');
      expect(result.match(/<script/gi)).toHaveLength(1); // the src tag below, no inline body
      expect(result).toMatch(/<script src="\/js\/tabs-persist\.js"><\/script>/);
      expect(result).toMatch(/<div class="ngdp-tabs" id="tabs-([a-z0-9]+)" data-tab-uid="\1" data-tab-storage-key="ngdp-tab-P-\1">/);
    });

    test('the tag has no defer or async, so it runs before Bootstrap loads, as the inline body did', async () => {
      const tag = /<script[^>]*tabs-persist\.js[^>]*>/.exec(await render(true))?.[0] ?? '';
      expect(tag).not.toMatch(/\b(defer|async)\b/);
    });

    test('persist=false writes neither the attributes nor the script tag', async () => {
      const result = await render(false);
      expect(result).not.toContain('data-tab-storage-key');
      expect(result).not.toContain('data-tab-uid');
      expect(result).not.toContain('<script');
      expect(result).toContain('class="ngdp-tabs"');
    });

    test('a page name is escaped as an attribute value, so it cannot close the tag or add one', async () => {
      const result = await render(true, 'x"><img src=1 onerror=alert(1)>&');
      expect(result).not.toContain('<img');
      expect(result).toMatch(/data-tab-storage-key="ngdp-tab-x&quot;&gt;&lt;img src=1 onerror=alert\(1\)&gt;&amp;-[a-z0-9]+"/);
    });
  });

  describe('output structure', () => {
    test('wraps output in ngdp-tabs div', async () => {
      const body = "[{Tab name='One'}]X[{/Tab}]";
      const result = await TabsPlugin.execute({ bodyContent: body }, {});
      expect(result).toContain('class="ngdp-tabs"');
    });

    test('includes tab-content wrapper', async () => {
      const body = "[{Tab name='One'}]X[{/Tab}]";
      const result = await TabsPlugin.execute({ bodyContent: body }, {});
      expect(result).toContain('class="tab-content"');
    });

    test('sets aria attributes on buttons', async () => {
      const body = "[{Tab name='Accessible'}]Content[{/Tab}]";
      const result = await TabsPlugin.execute({ bodyContent: body }, {});
      expect(result).toContain('aria-selected="true"');
      expect(result).toContain('role="tab"');
    });
  });

  describe('accordion mode (#1344)', () => {
    const body = "[{Tab name='One'}]Body one[{/Tab}][{Tab name='Two'}]Body two[{/Tab}]";
    const render = (params: Record<string, unknown>) => TabsPlugin.execute({ bodyContent: body, engine: makeEngine() }, params);

    test('renders native details/summary panes, first open, no nav, ids or script', async () => {
      const result = await render({ mode: 'accordion' });
      expect(result).toContain('<div class="ngdp-accordion">');
      expect(result.match(/<details class="ngdp-accordion-item"/g)).toHaveLength(2);
      expect(result).toContain('<details class="ngdp-accordion-item" open><summary>One</summary><div class="ngdp-accordion-body">');
      expect(result).toContain('<details class="ngdp-accordion-item"><summary>Two</summary>');
      expect(result.match(/ open/g)).toHaveLength(1);
      expect(result).toContain('Body one');
      expect(result).toContain('Body two');
      expect(result).not.toContain('nav-tabs');
      expect(result).not.toContain('<script');
      expect(result).not.toContain('data-bs-');
      expect(result).not.toContain('accordion-button');
      expect(result).not.toMatch(/ id="/);
      expect(result).not.toMatch(/ name="/);
    });

    test('closed=true starts every pane closed', async () => {
      const result = await render({ mode: 'accordion', closed: 'true' });
      expect(result.match(/<details /g)).toHaveLength(2);
      expect(result).not.toMatch(/<details[^>]* open/);
    });

    test('pane names with the same or an empty slug stay separate panes', async () => {
      const dup = "[{Tab name='A B'}]x[{/Tab}][{Tab name='A-B'}]y[{/Tab}][{Tab name='!!!'}]z[{/Tab}]";
      const r = await TabsPlugin.execute({ bodyContent: dup }, { mode: 'accordion' });
      expect(r.match(/<details /g)).toHaveLength(3);
      expect(r).not.toMatch(/ id="/);
    });

    test('tabs group ids come from a cryptographic source, not Math.random (code-scanning alert 410)', async () => {
      const spy = vi.spyOn(Math, 'random');
      try {
        const first = await render({});
        const second = await render({});
        expect(spy).not.toHaveBeenCalled();
        const idOf = (html: string) => /id="tabs-([0-9a-f]+)"/.exec(html)?.[1];
        expect(idOf(first)).toMatch(/^[0-9a-f]{8,}$/);
        expect(idOf(first)).not.toEqual(idOf(second));
      } finally {
        spy.mockRestore();
      }
    });

    test('escapes the title', async () => {
      const r = await TabsPlugin.execute({ bodyContent: "[{Tab name='<b>'}]x[{/Tab}]" }, { mode: 'accordion' });
      expect(r).toContain('&lt;b&gt;');
      expect(r).not.toContain('<b>');
    });

    test('style=pills param overrides the configured nav style', async () => {
      const r = await TabsPlugin.execute({ bodyContent: body, engine: makeEngine(makeConfigManager('tabs')) }, { style: 'pills' });
      expect(r).toContain('nav-pills');
    });

    test('no mode keeps the tabs output', async () => {
      expect(await render({})).toContain('nav-tabs');
    });
  });
});
