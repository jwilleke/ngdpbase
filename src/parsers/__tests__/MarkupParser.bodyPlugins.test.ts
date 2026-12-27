/**
 * #2786: body plugins. `[{Name params}]body[{/Name}]` runs the plugin once with
 * the body as `bodyContent`, and the plugin renders the body through the parser
 * so calls inside it expand. Real MarkupParser, PluginManager and RegionCache;
 * RenderingManager is a thin stand-in that renders through the same parser, as
 * the real one does.
 */
import MarkupParser from '../MarkupParser';
import PluginManager from '../../managers/PluginManager';
import TabsPlugin from '../../plugins/TabsPlugin';
import WidgetPlugin from '../../plugins/WidgetPlugin';
import TablePlugin from '../../plugins/TablePlugin';
import RegionCache from '../../cache/RegionCache';
import NodeCacheAdapter from '../../cache/NodeCacheAdapter';

type Ctx = {
  bodyContent: string | null;
  parameters: Record<string, string>;
  renderBody?: (markup: string) => Promise<string>;
};

describe('MarkupParser body plugins (#2786)', () => {
  let adapter: NodeCacheAdapter;
  let parser: MarkupParser;
  let probeBodies: Array<string | null>;
  let helloRuns: number;
  let clockRuns: number;

  beforeEach(async () => {
    adapter = new NodeCacheAdapter({ stdTTL: 300, checkperiod: 0, maxKeys: 100 });
    const regions = new Map<string, RegionCache>();
    const region = (name: string) => {
      if (!regions.has(name)) regions.set(name, new RegionCache(adapter as never, name, async () => '0'));
      return regions.get(name);
    };
    probeBodies = [];
    helloRuns = 0;
    clockRuns = 0;

    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: (_k: string, d: unknown) => d, getAllProperties: () => ({}) },
      CacheManager: { isInitialized: () => true, region },
      PageManager: { isSharedIndexable: () => true }
    };
    managers.RenderingManager = {
      converter: { makeHtml: (t: string) => t },
      renderMarkdown: (content: string, pageName: string, userContext: unknown, requestInfo: unknown, enclosing: unknown) =>
        parser.parse(content, { pageName, userContext, requestInfo, cacheDependencies: enclosing })
    };
    const engine = { getManager: (name: string) => managers[name] ?? null, logger: { info() {}, warn() {}, debug() {}, error() {} } };
    const plugins = new PluginManager(engine);
    managers.PluginManager = plugins;

    await plugins.registerPlugin('Probe', {
      execute: async (ctx: Ctx) => {
        probeBodies.push(ctx.bodyContent);
        const inner = ctx.bodyContent === null ? 'null' : await ctx.renderBody(ctx.bodyContent);
        return `<div class="probe" data-title="${ctx.parameters.title ?? ''}">${inner}</div>`;
      }
    });
    await plugins.registerPlugin('Hello', {
      execute: () => { helloRuns++; return '<b>HELLO-OUT</b>'; }
    });
    await plugins.registerPlugin('Clock', {
      volatile: true,
      execute: () => { clockRuns++; return `<i class="clock">${clockRuns}</i>`; }
    });
    await plugins.registerPlugin('Boom', {
      execute: () => { throw new Error('boom detail'); }
    });
    await plugins.registerPlugin('Tabs', TabsPlugin as never);
    await plugins.registerPlugin('Widget', WidgetPlugin as never);
    await plugins.registerPlugin('Table', TablePlugin as never);

    parser = new MarkupParser(engine);
    managers.MarkupParser = parser;
    await parser.initialize?.();
  });

  afterEach(async () => { await adapter.close(); });

  // The parser tags plugin output with data-plugin and data-jspwiki-id; the tests read the plugin's own markup.
  const render = async (content: string, pageName = 'Home') =>
    (await parser.parse(content, { pageName })).replace(/ data-(?:plugin|jspwiki-id)="[^"]*"/g, '');

  describe('the probe from the issue', () => {
    test("[{Probe title='A'}]before [{Hello}] after[{/Probe}] frames the body and expands the call inside it", async () => {
      const html = await render("[{Probe title='A'}]before [{Hello}] after[{/Probe}]");
      expect(html).toMatch(/<div class="probe" data-title="A">before <b>HELLO-OUT<\/b> after<\/div>/);
      expect(html).not.toContain('{/Probe}');
      expect(html).not.toContain('null');
    });

    test('the plugin gets the raw body, not rendered output', async () => {
      await render("[{Probe title='A'}]before [{Hello}] after[{/Probe}]");
      expect(probeBodies).toEqual(['before [{Hello}] after']);
    });

    test('a multi-line body with blank lines and markdown arrives whole', async () => {
      const body = '## Title\n\nfirst **bold** line\n\n- one\n- two';
      await render(`intro\n\n[{Probe}]\n${body}\n[{/Probe}]\n\noutro`);
      expect(probeBodies).toHaveLength(1);
      expect(probeBodies[0]).toContain(body);
    });

    test('text around the pair stays around it', async () => {
      const html = await render('lead [{Probe}]mid[{/Probe}] tail');
      expect(html.indexOf('lead')).toBeLessThan(html.indexOf('class="probe"'));
      expect(html.indexOf('mid')).toBeLessThan(html.indexOf('tail'));
    });
  });

  describe('escapes', () => {
    test('[[{Probe}] before the pair shows the call as text and runs nothing', async () => {
      const html = await render('[[{Probe title=\'A\'}]x[{/Probe}]');
      expect(probeBodies).toHaveLength(0);
      expect(html).toContain("[{Probe title='A'}]");
    });

    test('an escaped call inside a body is shown, not run', async () => {
      const html = await render('[{Probe}]see [[{Hello}] here[{/Probe}]');
      expect(helloRuns).toBe(0);
      expect(html).toContain('[{Hello}]');
      expect(probeBodies[0]).toBe('see [[{Hello}] here');
    });

    test('an escaped closing tag does not close the pair', async () => {
      const html = await render('[{Probe}]a [[{/Probe}] b[{/Probe}]');
      expect(probeBodies).toEqual(['a [[{/Probe}] b']);
      expect(html).toContain('[{/Probe}]');
    });
  });

  describe('nesting', () => {
    test('the same name nested pairs each close on their own end tag', async () => {
      const html = await render("[{Probe title='outer'}]a [{Probe title='inner'}]b[{/Probe}] c[{/Probe}]");
      expect(probeBodies).toContain("a [{Probe title='inner'}]b[{/Probe}] c");
      expect(html).toMatch(/data-title="outer">a <div class="probe" data-title="inner">b<\/div> c<\/div>/);
      expect(html).not.toContain('{/Probe}');
    });

    test('a different name nested inside renders inside', async () => {
      const html = await render('[{Probe title=\'o\'}][{Probe title=\'i\'}][{Hello}][{/Probe}][{/Probe}]');
      expect(html).toMatch(/data-title="o"><div class="probe" data-title="i"><b>HELLO-OUT<\/b><\/div><\/div>/);
    });

    test('two sibling pairs on one page are separate calls', async () => {
      const html = await render('[{Probe title=\'1\'}]one[{/Probe}] and [{Probe title=\'2\'}]two[{/Probe}]');
      expect(probeBodies).toEqual(['one', 'two']);
      expect(html).toMatch(/data-title="1">one<\/div> and <div class="probe" data-title="2">two<\/div>/);
    });
  });

  describe('unclosed and stray tags', () => {
    test('an opening tag with no end tag is the plain call it was before: no body, no error', async () => {
      const html = await render("[{Probe title='A'}]no end tag here");
      expect(probeBodies).toEqual([null]);
      expect(html).toContain('no end tag here');
    });

    test('a stray end tag runs nothing and breaks nothing', async () => {
      const html = await render('text [{/Probe}] more');
      expect(probeBodies).toHaveLength(0);
      expect(html).toContain('text');
      expect(html).toContain('more');
    });

    test('an end tag of another name does not close the pair', async () => {
      await render('[{Probe}]a[{/Other}]b');
      expect(probeBodies).toEqual([null]);
    });

    test('a call with no body inside a pair of another plugin is part of that body', async () => {
      const html = await render('[{Probe}][{Hello}][{/Probe}]');
      expect(helloRuns).toBe(1);
      expect(html).toMatch(/class="probe"[^>]*><b>HELLO-OUT<\/b><\/div>/);
    });

    test('a plugin that ignores bodies still runs once and leaves no end tag on the page', async () => {
      const html = await render('[{Hello}]ignored[{/Hello}]');
      expect(helloRuns).toBe(1);
      expect(html).not.toContain('{/Hello}');
    });
  });

  describe('code is not parsed', () => {
    test('a pair written in an inline code span is shown, not run', async () => {
      const html = await render('Write `[{Probe}]` then `[{/Probe}]` around it.');
      expect(probeBodies).toHaveLength(0);
      expect(html).toContain('[{Probe}]');
      expect(html).toContain('[{/Probe}]');
    });

    test('a pair inside a fenced code block is shown, not run', async () => {
      const html = await render('```\n[{Probe}]x[{/Probe}]\n```');
      expect(probeBodies).toHaveLength(0);
      expect(html).toContain('[{Probe}]x[{/Probe}]');
    });

    test('a fenced block inside a body reaches the plugin as it was written', async () => {
      await render('[{Probe}]\nbefore\n\n```\n[{Hello}]\n```\n\nafter\n[{/Probe}]');
      expect(probeBodies).toHaveLength(1);
      expect(probeBodies[0]).toContain('```\n[{Hello}]\n```');
      expect(helloRuns).toBe(0);
    });
  });

  describe('failures stay inside the call', () => {
    test('a throwing plugin with a body does not break the page around it', async () => {
      const html = await render('before [{Boom}]body[{/Boom}] after [{Hello}]');
      expect(html).toContain('before');
      expect(html).toContain('after');
      expect(html).toContain('HELLO-OUT');
    });

    test('a throwing plugin inside a body does not break the body around it', async () => {
      const html = await render('[{Probe}]a [{Boom}] b [{Hello}][{/Probe}]');
      expect(html).toContain('class="probe"');
      expect(html).toContain('HELLO-OUT');
      expect(html).toContain(' b ');
    });
  });

  describe('a fenced block after a quote inside a body (#3001)', () => {
    // Step 0.3 writes a fence that follows a quote as `~~~`, placeholder, `~~~` so the quote ends;
    // Step 0.4 restores the fence into the body and must take those wrapper lines off again.
    test('the body holds the fence as it was written, with no synthetic ~~~ lines', async () => {
      await render('[{Probe}]\n> quoted\n```\ncode here\n```\n[{/Probe}]');
      expect(probeBodies).toHaveLength(1);
      expect(probeBodies[0]).toBe('\n> quoted\n```\ncode here\n```\n');
    });

    test('a ~~~ fence the author wrote after a quote is kept as written', async () => {
      await render('[{Probe}]\n> quoted\n~~~\ncode here\n~~~\n[{/Probe}]');
      expect(probeBodies[0]).toBe('\n> quoted\n~~~\ncode here\n~~~\n');
    });
  });

  describe('Widget frame (#3001)', () => {
    test("[{Widget title='T'}][{Hello}][{/Widget}] renders one card with the title and the inner output", async () => {
      const html = await render("[{Widget title='T'}][{Hello}][{/Widget}]");
      expect(html.match(/class="card /g)).toHaveLength(1);
      expect(html).toContain('<h6 class="mb-0 fw-bold">T</h6>');
      expect(html).toContain('<b>HELLO-OUT</b>');
      expect(html).not.toContain('{/Widget}');
    });

    test('a throwing inner plugin shows could not be read inside the card and leaves the rest of the page intact', async () => {
      const html = await render("before [{Hello}]\n\n[{Widget title='T'}]a [{Boom}] b [{Hello}][{/Widget}]\n\nafter");
      expect(html).toContain('before <b>HELLO-OUT</b>');
      expect(html).toContain('could not be read');
      expect(html).not.toContain('boom detail');
      expect(html).not.toContain("Plugin 'Boom'");
      expect(html).toMatch(/<div class="mt-3">\s*a [^]*could not be read[^]* b <b>HELLO-OUT<\/b>[^]*<\/div>/);
      expect(html).toContain('after');
    });

    test('the JSPWiki [{Table}] marker is left alone: no card, no output of its own', async () => {
      const html = await render('[{Table}]\n|| # || Col ||\n| # | one |');
      expect(html).not.toContain('class="card');
      expect(html).not.toContain('could not be read');
      expect(html).not.toContain('[{Table}]');
    });

    test('a Widget inside a Widget frames both', async () => {
      const html = await render("[{Widget title='outer'}][{Widget title='inner'}][{Hello}][{/Widget}][{/Widget}]");
      expect(html.match(/class="card /g)).toHaveLength(2);
      expect(html).toContain('>outer</h6>');
      expect(html).toContain('>inner</h6>');
    });
  });

  describe('page cache', () => {
    test('the same page is rendered once and served from the cache the second time', async () => {
      const page = '[{Probe title=\'A\'}]x [{Hello}][{/Probe}]';
      const first = await render(page);
      const second = await render(page);
      expect(second).toBe(first);
      expect(probeBodies).toHaveLength(1);
      expect(helloRuns).toBe(1);
    });

    test('a change to the body gives a different render, never the cached one', async () => {
      const a = await render('[{Probe}]one[{/Probe}]');
      const b = await render('[{Probe}]two[{/Probe}]');
      expect(a).toContain('one');
      expect(b).toContain('two');
      expect(b).not.toContain('one');
    });

    test('a volatile plugin inside a body keeps the whole page out of the cache', async () => {
      const page = '[{Probe}]now [{Clock}][{/Probe}]';
      await render(page);
      await render(page);
      expect(clockRuns).toBe(2);
    });
  });

  describe('existing Tabs behaviour', () => {
    test('a Tabs block on a page renders its tabs from the Tab pairs inside', async () => {
      const html = await render("[{Tabs}][{Tab name='One'}]first[{/Tab}][{Tab name='Two'}]second[{/Tab}][{/Tabs}]");
      expect(html).toContain('ngdp-tabs');
      expect(html).toContain('>One</button>');
      expect(html).toContain('>Two</button>');
      expect(html).not.toContain('{/Tab');
    });

    test('the saved-tab key and the static script tag survive the page render (#1733)', async () => {
      const html = await render("[{Tabs}][{Tab name='One'}]first[{/Tab}][{Tab name='Two'}]second[{/Tab}][{/Tabs}]");
      expect(html).toMatch(/<div class="ngdp-tabs"[^>]* data-tab-uid="([a-z0-9]+)" data-tab-storage-key="ngdp-tab-[^"]*-\1"/);
      expect(html).toContain('<script src="/js/tabs-persist.js"></script>');
      expect(html).not.toContain('localStorage');
    });

    test('Template:PageTabs content still reaches TabsPlugin as it does today: the plugin reads Tab pairs from the raw body', async () => {
      const out = await (TabsPlugin as unknown as { execute(c: unknown): Promise<string> }).execute({
        bodyContent: "[{Tab name='A'}]a body[{/Tab}]",
        pageName: 'P',
        engine: { getManager: () => undefined }
      });
      expect(out).toContain('>A</button>');
      expect(out).toContain('a body');
    });
  });
});
