/**
 * ListPlugin tests (#3001): `[{List}]` shows rows. The rows are Markdown lines
 * written between `[{List}]` and `[{/List}]`, or the pages a tag, category or
 * where query finds among those the viewer may open.
 */
import ListPluginModule from '../ListPlugin';
import { asExecuted } from '../../test-support/plugins';
import { build, WIKI } from '../../test-support/pageDataContext';
import type { PluginContext, PluginParams, SimplePlugin } from '../types';

const ListPlugin = asExecuted(ListPluginModule) as unknown as SimplePlugin;
const run = async (context: PluginContext, params: PluginParams): Promise<string> =>
  (ListPlugin.execute as (c: PluginContext, p: PluginParams) => Promise<string>)(context, params);

const items = (html: string): string[] => [...html.matchAll(/<li[^>]*>([^]*?)<\/li>/g)].map((m) => m[1]);

describe('ListPlugin', () => {
  test('is named ListPlugin so [{List}] finds it', () => {
    expect(ListPlugin.name).toBe('ListPlugin');
  });

  describe('inline rows', () => {
    test('one list item per non-blank line, bullets removed, each rendered on its own', async () => {
      const seen: string[] = [];
      const { context } = build({
        body: '- one\n\n* two **bold**\nthree\n',
        renderBody: async (m) => { seen.push(m); return `<p>${m.toUpperCase()}</p>`; }
      });
      const html = await run(context, {});
      expect(seen).toEqual(['one', 'two **bold**', 'three']);
      expect(items(html)).toEqual(['ONE', 'TWO **BOLD**', 'THREE']);
    });

    test('a row keeps the markup renderBody gives it, apart from its wrapping paragraph', async () => {
      const { context } = build({ body: 'a [link|Page]', renderBody: async () => '<p>a <a href="/view/Page">link</a></p>' });
      expect(items(await run(context, {}))).toEqual(['a <a href="/view/Page">link</a>']);
    });

    test('without renderBody the rows are escaped text', async () => {
      const { context } = build({ body: '<script>x</script>\nplain', renderBody: null });
      const html = await run(context, {});
      expect(html).not.toContain('<script>');
      expect(items(html)).toEqual(['&lt;script&gt;x&lt;/script&gt;', 'plain']);
    });

    test('an empty body shows the empty message', async () => {
      const { context } = build({ body: '  \n \n' });
      expect(await run(context, { empty: 'Nothing yet' })).toContain('Nothing yet');
    });

    test('reads no pages', async () => {
      const { context, calls } = build({ body: 'a' });
      await run(context, {});
      expect(calls.listed).toEqual([]);
    });
  });

  describe('a page query', () => {
    test('one wiki link per page found, sorted by title', async () => {
      const html = await run(build().context, { tag: 'ops' });
      expect(items(html)).toEqual([
        '<a href="/view/Alpha" class="wikipage">Alpha</a>',
        '<a href="/view/Gamma" class="wikipage">Gamma</a>'
      ]);
    });

    test('never lists a page the viewer may not open', async () => {
      const html = await run(build().context, { tag: 'ops' });
      expect(html).not.toContain('Secret');
    });

    test('where and category work too', async () => {
      expect(items(await run(build().context, { where: 'status=closed' }))).toHaveLength(1);
      expect(items(await run(build().context, { category: 'Notes' }))).toHaveLength(2);
    });

    test('sort=title-desc and sort=modified-desc', async () => {
      const byTitle = await run(build().context, { category: 'Notes', sort: 'title-desc' });
      expect(byTitle.indexOf('Gamma')).toBeLessThan(byTitle.indexOf('Alpha'));
      const byModified = await run(build().context, { tag: 'ops', sort: 'modified-desc' });
      expect(byModified.indexOf('Gamma')).toBeLessThan(byModified.indexOf('Alpha'));
    });

    test('limit caps the rows and says how many there were', async () => {
      const html = await run(build().context, { where: 'status=open', limit: '1' });
      expect(items(html)).toHaveLength(1);
      expect(html).toContain('Showing 1 of 2');
    });

    test('no limit note when everything fits', async () => {
      expect(await run(build().context, { where: 'status=open' })).not.toContain('Showing');
    });

    test('a title is escaped', async () => {
      const wiki = { ...WIKI, Evil: { title: '<script>alert(1)</script>', 'user-keywords': ['bad'] } };
      const html = await run(build({ wiki }).context, { tag: 'bad' });
      expect(html).not.toContain('<script>');
      expect(html).toContain('&lt;script&gt;');
    });

    test('nothing found shows the empty message, the default or empty=', async () => {
      expect(await run(build().context, { tag: 'nothing-has-this' })).toContain('Nothing to show.');
      expect(await run(build().context, { tag: 'nothing-has-this', empty: 'No ops pages' })).toContain('No ops pages');
    });
  });

  describe('what the author wrote', () => {
    test('rows and a query together say to pick one', async () => {
      const html = await run(build({ body: 'a' }).context, { tag: 'ops' });
      expect(html).toContain('either');
      expect(items(html)).toEqual([]);
    });

    test('neither says what to add', async () => {
      const html = await run(build().context, {});
      expect(html).toContain('List needs');
      expect(html).toContain('/List');
    });

    test('a limit that is not a positive number is an error that says so', async () => {
      const html = await run(build().context, { tag: 'ops', limit: 'lots' });
      expect(html).toContain('Invalid "limit"');
      expect(items(html)).toEqual([]);
    });

    test('where on a withheld field is an error and lists no page', async () => {
      const html = await run(build().context, { where: 'acl=secret-acl-text' });
      expect(html).toContain('cannot be used');
      expect(html).not.toContain('Gamma');
    });

    test('a bad where is an error that says how to write it', async () => {
      expect(await run(build().context, { where: 'status' })).toContain('key=value');
    });
  });
});
