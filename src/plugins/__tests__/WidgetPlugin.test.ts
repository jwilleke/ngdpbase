/**
 * WidgetPlugin tests (#3001)
 *
 * `[{Widget title='T'}]body[{/Widget}]` frames its body as one card through
 * views/_card-summary.ejs, and turns an inner `Plugin 'X' error: ...` into
 * "could not be read" so one broken call never breaks the page.
 *
 * Covers:
 * - the card: title, icon, hint, badge, collapsible, collapsed
 * - `collapsible='false'` emits no bare <summary>
 * - `icon` is allowlisted to /^fa-[a-z0-9-]+$/i
 * - the error boundary: bare, inside <p>, beside healthy output, never leaking the raw error
 * - PluginContext declares bodyContent and renderBody
 */

import WidgetPlugin from '../WidgetPlugin';
import type { PluginContext, PluginParams } from '../types';

const COULD_NOT = 'could not be read';

type RenderBody = (markup: string) => Promise<string>;

const run = async (
  params: PluginParams,
  body: string | null,
  renderBody: RenderBody | null = async (m) => m
): Promise<string> => {
  const context = {
    pageName: 'P',
    linkGraph: {},
    formatters: { escapeHtml: (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') },
    bodyContent: body,
    ...(renderBody ? { renderBody } : {})
  } as unknown as PluginContext;
  return (WidgetPlugin.execute as (c: PluginContext, p: PluginParams) => Promise<string>)(context, params);
};

describe('WidgetPlugin', () => {
  describe('metadata', () => {
    test('is named WidgetPlugin so [{Widget}] finds it', () => {
      expect(WidgetPlugin.name).toBe('WidgetPlugin');
      expect(typeof WidgetPlugin.execute).toBe('function');
    });
  });

  describe('PluginContext', () => {
    test('declares bodyContent and renderBody', () => {
      expectTypeOf<PluginContext['bodyContent']>().toEqualTypeOf<string | null | undefined>();
      expectTypeOf<PluginContext['renderBody']>().toEqualTypeOf<RenderBody | undefined>();
    });
  });

  describe('the card', () => {
    test('one card with the title and the inner output', async () => {
      const html = await run({ title: 'T' }, 'inner');
      expect(html.match(/class="card /g)).toHaveLength(1);
      expect(html).toContain('<summary class="card-summary">');
      expect(html).toContain('<h6 class="mb-0 fw-bold">T</h6>');
      expect(html).toMatch(/<div class="mt-3">\s*inner\s*<\/div>/);
    });

    test('the body is rendered through renderBody, handed the body as written', async () => {
      const seen: string[] = [];
      const html = await run({ title: 'T' }, 'a [{Hello}] b', async (m) => { seen.push(m); return '<b>HELLO</b>'; });
      expect(seen).toEqual(['a [{Hello}] b']);
      expect(html).toContain('<b>HELLO</b>');
    });

    test('the title is escaped', async () => {
      const html = await run({ title: '<img src=x onerror=alert(1)>' }, 'x');
      expect(html).not.toContain('<img');
      expect(html).toContain('&lt;img');
    });

    test('an icon, a hint and a badge go into the header', async () => {
      const html = await run({ title: 'T', icon: 'fa-key', hint: 'a note', badge: '3' }, 'x');
      expect(html).toContain('class="fas fa-key"');
      expect(html).toContain('a note');
      expect(html).toMatch(/<span class="badge [^"]*ms-auto">3<\/span>/);
    });

    test('a card is open and collapsible by default', async () => {
      const html = await run({ title: 'T' }, 'x');
      expect(html).toMatch(/<details open>/);
      expect(html).toContain('card-summary-chevron');
    });

    test("collapsed='true' opens the card closed", async () => {
      const html = await run({ title: 'T', collapsed: 'true' }, 'x');
      expect(html).toContain('<details>');
      expect(html).not.toContain('<details open');
    });

    test('no body renders an empty card, not an error', async () => {
      const html = await run({ title: 'T' }, null);
      expect(html).toContain('<h6 class="mb-0 fw-bold">T</h6>');
    });

    test('without renderBody the body is shown as escaped text, never as HTML', async () => {
      const html = await run({ title: 'T' }, '<script>x</script>', null);
      expect(html).not.toContain('<script>x</script>');
      expect(html).toContain('&lt;script&gt;');
    });
  });

  describe("collapsible='false'", () => {
    test('emits no <summary> and no <details>, only the header line and the body', async () => {
      const html = await run({ title: 'T', collapsible: 'false' }, 'inner');
      expect(html).not.toContain('<summary');
      expect(html).not.toContain('</summary');
      expect(html).not.toContain('<details');
      expect(html).not.toContain('card-summary-chevron');
      expect(html).toContain('class="card-summary"');
      expect(html).toContain('<h6 class="mb-0 fw-bold">T</h6>');
      expect(html).toContain('inner');
    });

    test('collapsed is ignored, since nothing can be opened', async () => {
      const html = await run({ title: 'T', collapsible: 'false', collapsed: 'true' }, 'inner');
      expect(html).not.toContain('<details');
      expect(html).toContain('inner');
    });

    test('false, 0 and no are all read as false; anything else leaves the card collapsible', async () => {
      for (const v of ['false', 'FALSE', '0', 'no']) {
        expect(await run({ title: 'T', collapsible: v }, 'x')).not.toContain('<summary');
      }
      for (const v of ['true', 'yes', '1', '']) {
        expect(await run({ title: 'T', collapsible: v }, 'x')).toContain('<summary');
      }
    });
  });

  describe('icon allowlist', () => {
    test.each([
      ['fa-key'],
      ['fa-chart-line'],
      ['FA-KEY'],
      ['fa-1']
    ])('%s is used', async (icon) => {
      expect(await run({ title: 'T', icon }, 'x')).toContain(`class="fas ${icon}"`);
    });

    test.each([
      ['fa-key" onclick="alert(1)'],
      ['"><script>alert(1)</script>'],
      ['key'],
      ['fas fa-key'],
      ['fa-key fa-spin'],
      ['fa-'],
      ['fa-key\nonclick'],
      ['']
    ])('%j is not put in the markup, the default icon is used', async (icon) => {
      const html = await run({ title: 'T', icon }, 'x');
      expect(html).not.toContain('onclick');
      expect(html).not.toContain('<script');
      expect(html).not.toContain(`class="fas ${icon}"`);
      expect(html).toMatch(/<i class="fas fa-[a-z0-9-]+" aria-hidden="true"><\/i>/);
    });
  });

  describe('error boundary', () => {
    const asBoom = (detail = 'boom detail') => `Plugin 'Boom' error: ${detail}`;
    const wrapped = (detail = 'boom detail') =>
      `<span class="wiki-plugin" data-plugin="Boom" data-jspwiki-id="3">${asBoom(detail)}</span>`;

    const frameOf = (html: string) => (html.match(/<div class="mt-3">([^]*)<\/div>/) ?? [])[1] ?? '';

    const expectContained = (html: string) => {
      expect(html).toContain(COULD_NOT);
      expect(html).not.toContain('boom detail');
      expect(html).not.toContain("Plugin 'Boom'");
      expect(html).not.toMatch(/Plugin '[^']*' error/);
    };

    test('a bare error is replaced', async () => {
      const html = await run({ title: 'T' }, 'x', async () => asBoom());
      expectContained(html);
    });

    test('an error wrapped in the parser span is replaced, span and all', async () => {
      const html = await run({ title: 'T' }, 'x', async () => wrapped());
      expectContained(html);
      expect(html).not.toContain('data-plugin="Boom"');
    });

    test('an error inside <p> is replaced and the <p> stays', async () => {
      const html = await run({ title: 'T' }, 'x', async () => `<p>${asBoom()}</p>`);
      expectContained(html);
      expect(frameOf(html)).toMatch(new RegExp(`<p>[^]*${COULD_NOT}[^]*</p>`));
    });

    test('a wrapped error inside <p> is replaced', async () => {
      expectContained(await run({ title: 'T' }, 'x', async () => `<p>${wrapped()}</p>`));
    });

    test('healthy sibling paragraphs before and after the failing one are kept', async () => {
      const html = await run({ title: 'T' }, 'x', async () =>
        `<p>healthy before</p>\n<p>${wrapped()}</p>\n<p>healthy after</p>`);
      expectContained(html);
      expect(html).toContain('<p>healthy before</p>');
      expect(html).toContain('<p>healthy after</p>');
    });

    test('healthy text and output on the same line as the failing call are kept', async () => {
      const html = await run({ title: 'T' }, 'x', async () =>
        `<p>text before ${wrapped()} text after <b>HELLO-OUT</b></p>`);
      expectContained(html);
      expect(html).toContain('text before ');
      expect(html).toContain(' text after <b>HELLO-OUT</b></p>');
    });

    test('an unwrapped error on a line of its own keeps the lines around it', async () => {
      const html = await run({ title: 'T' }, 'x', async () => `line one\n${asBoom()}\nline three <b>HELLO-OUT</b>`);
      expectContained(html);
      expect(html).toContain('line one\n');
      expect(html).toContain('\nline three <b>HELLO-OUT</b>');
    });

    test('an error in a list item keeps the other items', async () => {
      const html = await run({ title: 'T' }, 'x', async () => `<ul><li>ok</li><li>${wrapped()}</li><li>also ok</li></ul>`);
      expectContained(html);
      expect(html).toContain('<li>ok</li>');
      expect(html).toContain('<li>also ok</li>');
    });

    test('every failing call is replaced, not only the first', async () => {
      const html = await run({ title: 'T' }, 'x', async () =>
        `<p>${wrapped('first detail')}</p><p>ok</p><p>${wrapped('second detail')}</p>`);
      expect(html.match(new RegExp(COULD_NOT, 'g'))).toHaveLength(2);
      expect(html).not.toContain('first detail');
      expect(html).not.toContain('second detail');
      expect(html).toContain('<p>ok</p>');
    });

    test('the plugin name in the error does not matter', async () => {
      const html = await run({ title: 'T' }, 'x', async () => "<p>Plugin 'Some Other-Plugin' error: x y z</p>");
      expect(html).toContain(COULD_NOT);
      expect(html).not.toContain('Some Other-Plugin');
    });

    test('healthy output that only talks about errors is left alone', async () => {
      const text = '<p>An error: this is just text, and so is Plugin Foo error</p>';
      const html = await run({ title: 'T' }, 'x', async () => text);
      expect(html).toContain(text);
      expect(html).not.toContain(COULD_NOT);
    });

    test('a failing renderBody does not take the page down: the card says could not be read', async () => {
      const html = await run({ title: 'T' }, 'x', async () => { throw new Error('render exploded'); });
      expect(html).toContain('<h6 class="mb-0 fw-bold">T</h6>');
      expect(html).toContain(COULD_NOT);
      expect(html).not.toContain('render exploded');
    });
  });
});
