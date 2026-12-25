/**
 * DataTablePlugin tests (#3001): `[{DataTable}]` shows a table. The rows are
 * `a | b | c` lines between `[{DataTable}]` and `[{/DataTable}]`, the first
 * being the header, or the pages a tag, category or where query finds among
 * those the viewer may open, with the columns the author names.
 *
 * The JSPWiki `[{Table}]` marker (TablePlugin) keeps its name and its empty
 * output: the new plugin is DataTable so no existing page changes meaning.
 */
import DataTablePluginModule from '../DataTablePlugin';
import TablePlugin from '../TablePlugin';
import { asExecuted } from '../../test-support/plugins';
import { build, WIKI } from '../../test-support/pageDataContext';
import type { PluginContext, PluginParams, SimplePlugin } from '../types';

const DataTablePlugin = asExecuted(DataTablePluginModule) as unknown as SimplePlugin;
const run = async (context: PluginContext, params: PluginParams): Promise<string> =>
  (DataTablePlugin.execute as (c: PluginContext, p: PluginParams) => Promise<string>)(context, params);

const headers = (html: string): string[] => [...html.matchAll(/<th>([^]*?)<\/th>/g)].map((m) => m[1]);
/** Cells of each body row, found with split and indexOf so no pattern can backtrack. */
const rows = (html: string): string[][] =>
  html
    .split('<tr>')
    .slice(1)
    .map((chunk) => chunk.split('</tr>')[0] ?? '')
    .map((row) =>
      row
        .split('</td>')
        .slice(0, -1)
        .map((cell) => cell.slice(cell.indexOf('>', cell.indexOf('<td')) + 1))
    )
    .filter((cells) => cells.length > 0);

/** What a Markdown parser does with one cell. */
const paragraph = async (m: string): Promise<string> => `<p>${m}</p>`;

describe('DataTablePlugin', () => {
  test('is named DataTablePlugin so [{DataTable}] finds it', () => {
    expect(DataTablePlugin.name).toBe('DataTablePlugin');
  });

  describe('[{Table}] is left alone', () => {
    test('TablePlugin keeps its name and its empty output', () => {
      expect(TablePlugin.name).toBe('TablePlugin');
      expect((TablePlugin.execute as (c: unknown, p: unknown) => string)({}, {})).toBe('');
    });

    test('the two plugins do not share a name', () => {
      expect(DataTablePlugin.name).not.toBe(TablePlugin.name);
    });
  });

  describe('inline rows', () => {
    test('the first line is the header, the rest are rows', async () => {
      const { context } = build({ body: 'Name | Role\nJim | manager\nGus | reviewer', renderBody: paragraph });
      const html = await run(context, {});
      expect(headers(html)).toEqual(['Name', 'Role']);
      expect(rows(html)).toEqual([['Jim', 'manager'], ['Gus', 'reviewer']]);
    });

    test('a Markdown table pastes in: edge pipes trimmed, the --- line skipped', async () => {
      const { context } = build({ body: '| Name | Role |\n|---|:---:|\n| Jim | manager |', renderBody: paragraph });
      const html = await run(context, {});
      expect(headers(html)).toEqual(['Name', 'Role']);
      expect(rows(html)).toEqual([['Jim', 'manager']]);
    });

    test('a pipe inside a [link|Page] or a [{plugin a="x|y"}] does not split the cell', async () => {
      const seen: string[] = [];
      const { context } = build({
        body: 'A | B\n[go|Some Page] | [{Hello a="x|y"}]',
        renderBody: async (m) => { seen.push(m); return `<p>${m}</p>`; }
      });
      const html = await run(context, {});
      expect(rows(html)).toEqual([['[go|Some Page]', '[{Hello a="x|y"}]']]);
      expect(seen).toContain('[go|Some Page]');
    });

    test('a short row is padded, a long row widens the table', async () => {
      const { context } = build({ body: 'A | B\n1\n2 | 3 | 4', renderBody: paragraph });
      const html = await run(context, {});
      expect(headers(html)).toEqual(['A', 'B', '']);
      expect(rows(html)).toEqual([['1', '', ''], ['2', '3', '4']]);
    });

    test('a cell is rendered through renderBody and loses only its wrapping paragraph', async () => {
      const { context } = build({ body: 'A\n**x**', renderBody: async (m) => (m === '**x**' ? '<p><strong>x</strong></p>' : `<p>${m}</p>`) });
      expect(rows(await run(context, {}))).toEqual([['<strong>x</strong>']]);
    });

    test('without renderBody cells are escaped text', async () => {
      const { context } = build({ body: 'A\n<script>x</script>', renderBody: null });
      const html = await run(context, {});
      expect(html).not.toContain('<script>');
      expect(rows(html)).toEqual([['&lt;script&gt;x&lt;/script&gt;']]);
    });

    test('a header is escaped', async () => {
      const { context } = build({ body: '<b>H</b>\nx', renderBody: paragraph });
      expect(headers(await run(context, {}))).toEqual(['&lt;b&gt;H&lt;/b&gt;']);
    });

    test('the table is sortable and reads no pages', async () => {
      const { context, calls } = build({ body: 'A\n1', renderBody: paragraph });
      expect(await run(context, {})).toContain('class="plugin-table sortable"');
      expect(calls.listed).toEqual([]);
    });

    test('a header with no rows shows the empty message', async () => {
      const { context } = build({ body: 'A | B', renderBody: paragraph });
      expect(await run(context, { empty: 'No rows yet' })).toContain('No rows yet');
    });
  });

  describe('a page query', () => {
    test('with no columns: the page as a link, and when it changed', async () => {
      const html = await run(build().context, { tag: 'ops', sort: 'modified-desc' });
      expect(headers(html)).toEqual(['Title', 'Modified']);
      const body = rows(html);
      expect(body.map((r) => r[0])).toEqual([
        '<a href="/view/Gamma" class="wikipage">Gamma</a>',
        '<a href="/view/Alpha" class="wikipage">Alpha</a>'
      ]);
      expect(body[0]?.[1]).toContain('2026');
    });

    test('never lists a page the viewer may not open', async () => {
      expect(await run(build().context, { tag: 'ops' })).not.toContain('Secret');
    });

    test('columns names the columns, key:Label renames a header', async () => {
      const html = await run(build().context, { where: 'status=open', columns: 'title:Page, author, status:State, category, tags', sort: 'title' });
      expect(headers(html)).toEqual(['Page', 'Author', 'State', 'Category', 'Tags']);
      expect(rows(html)[0]).toEqual(['<a href="/view/Alpha" class="wikipage">Alpha</a>', 'jim', 'open', 'Notes', 'ops, Weekly']);
    });

    test('category falls back to system-category, a list field is joined', async () => {
      const html = await run(build().context, { tag: 'capture', columns: 'title,category,owner' });
      expect(rows(html)[0]?.slice(1)).toEqual(['general', 'jim, gus']);
    });

    test('a field a page lacks is an empty cell', async () => {
      const html = await run(build().context, { tag: 'capture', columns: 'title,status,priority' });
      expect(rows(html)[0]?.slice(1)).toEqual(['closed', '']);
    });

    test('a number field is shown as written', async () => {
      const html = await run(build().context, { tag: 'weekly', columns: 'title,priority' });
      expect(rows(html)[0]?.[1]).toBe('2');
    });

    test('a field that holds access rules is refused, and its value is never shown', async () => {
      const html = await run(build().context, { where: 'status=open', columns: 'title,acl' });
      expect(html).toContain('"acl" cannot be shown');
      expect(html).not.toContain('secret-acl-text');
      expect(html).not.toContain('<table');
    });

    test('where on a withheld field is refused, so it is no oracle for the field', async () => {
      const html = await run(build().context, { where: 'acl=secret-acl-text' });
      expect(html).toContain('cannot be used');
      expect(html).not.toContain('Gamma');
      expect(html).not.toContain('<table');
    });

    test('a tags column shows the tags field too, as the tag filter matches it', async () => {
      const wiki = { ...WIKI, Tagged: { title: 'Tagged', tags: ['alpha', 'beta'], 'user-keywords': ['ops'] } };
      const html = await run(build({ wiki }).context, { tag: 'beta', columns: 'title,tags' });
      expect(rows(html)[0]?.[1]).toBe('ops, alpha, beta');
    });

    test('a value is escaped', async () => {
      const wiki = { ...WIKI, Evil: { title: 'Evil', 'user-keywords': ['bad'], note: '<img src=x onerror=alert(1)>' } };
      const html = await run(build({ wiki }).context, { tag: 'bad', columns: 'title,note' });
      expect(html).not.toContain('<img');
      expect(html).toContain('&lt;img');
    });

    test('sort and limit apply, and the limit says how many there were', async () => {
      const html = await run(build().context, { where: 'status=open', sort: 'title-desc', limit: '1' });
      expect(rows(html)).toHaveLength(1);
      expect(rows(html)[0]?.[0]).toContain('Gamma');
      expect(html).toContain('Showing 1 of 2');
    });

    test('a modified column carries its ISO time so the table sorts on it', async () => {
      const html = await run(build().context, { tag: 'weekly' });
      expect(html).toContain('data-sort="2026-03-01T10:00:00.000Z"');
    });

    test('nothing found shows the empty message', async () => {
      expect(await run(build().context, { tag: 'nothing-has-this' })).toContain('Nothing to show.');
    });
  });

  describe('what the author wrote', () => {
    test('rows and a query together say to pick one', async () => {
      const html = await run(build({ body: 'A\n1', renderBody: paragraph }).context, { tag: 'ops' });
      expect(html).toContain('either');
      expect(html).not.toContain('<table');
    });

    test('neither says what to add', async () => {
      const html = await run(build().context, {});
      expect(html).toContain('DataTable needs');
      expect(html).toContain('/DataTable');
    });

    test('columns with a query is fine, columns with inline rows is ignored', async () => {
      const html = await run(build({ body: 'A\n1', renderBody: paragraph }).context, { columns: 'title' });
      expect(headers(html)).toEqual(['A']);
    });

    test('a limit that is not a positive number is an error that says so', async () => {
      expect(await run(build().context, { tag: 'ops', limit: '0' })).toContain('Invalid "limit"');
    });

    test('a bad where is an error that says how to write it', async () => {
      expect(await run(build().context, { where: 'status' })).toContain('key=value');
    });
  });
});
