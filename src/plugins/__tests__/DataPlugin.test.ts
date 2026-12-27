/**
 * DataPlugin tests (#2074): `[{Data source='slug.name' format='table'}]` shows
 * the rows a data source an add-on registered returns, through core's
 * formatters, so an add-on never writes HTML and core escapes every value.
 *
 * The source decides what the viewer may see; these tests check what core does
 * with what it returns: render, escape, sort, cut, and never turn a source's
 * failure into an error page.
 */
import path from 'path';
import DataPluginModule from '../DataPlugin';
import PluginManager from '../../managers/PluginManager';
import { DataSourceRegistry, type AddonDataSource } from '../../utils/dataSources';
import { asExecuted } from '../../test-support/plugins';
import type { PluginContext, PluginParams, SimplePlugin } from '../types';
import logger from '../../utils/logger';

vi.mock('../../utils/logger', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }
}));

const DataPlugin = asExecuted(DataPluginModule) as unknown as SimplePlugin;
const VIEWER = { username: 'viewer', roles: ['reader', 'All'] };

interface Harness {
  context: PluginContext;
  registry: DataSourceRegistry;
  dependsOn: ReturnType<typeof vi.fn>;
  markVolatile: ReturnType<typeof vi.fn>;
}

function harness(options: { userContext?: unknown; noAddonsManager?: boolean } = {}): Harness {
  const registry = new DataSourceRegistry();
  const dependsOn = vi.fn();
  const markVolatile = vi.fn();
  const context = {
    pageName: 'Dues',
    linkGraph: {},
    userContext: 'userContext' in options ? options.userContext : VIEWER,
    dependsOn,
    markVolatile,
    engine: { getManager: (name: string) => (name === 'AddonsManager' && !options.noAddonsManager ? { dataSources: registry } : undefined) }
  } as unknown as PluginContext;
  return { context, registry, dependsOn, markVolatile };
}

const run = async (h: Harness, params: PluginParams): Promise<string> =>
  (DataPlugin.execute as (c: PluginContext, p: PluginParams) => Promise<string>)(h.context, params);

/** One source, `acct.dues`, with three rows. */
const DUES: AddonDataSource = {
  name: 'dues',
  dependsOn: ['DuesManager'],
  read: async () => ({
    columns: [
      { key: 'month', label: 'Month' },
      { key: 'amount', label: 'Amount', type: 'money', currency: 'USD' },
      { key: 'status', label: 'Status' }
    ],
    rows: [
      { month: '2026-02', amount: 125050, status: 'paid' },
      { month: '2026-03', amount: 99, status: 'open' },
      { month: '2026-01', amount: 5, status: 'paid' }
    ]
  })
};

const headers = (html: string): string[] => [...html.matchAll(/<th>([^]*?)<\/th>/g)].map((m) => m[1]);
const rows = (html: string): string[][] =>
  html.split('<tr>').slice(1).map((chunk) => chunk.split('</tr>')[0] ?? '')
    .map((row) => row.split('</td>').slice(0, -1).map((cell) => cell.slice(cell.indexOf('>', cell.indexOf('<td')) + 1)))
    .filter((cells) => cells.length > 0);

beforeEach(() => vi.clearAllMocks());

describe('DataPlugin', () => {
  test('is named DataPlugin so [{Data}] finds it', () => {
    expect(DataPlugin.name).toBe('DataPlugin');
  });

  test('[{Data}] resolves through PluginManager, and with no add-on host its source is "Not available"', async () => {
    const engine = {
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
      getManager: (name: string) => (name === 'ConfigurationManager'
        ? { getProperty: (key: string, fallback: unknown) => (key === 'ngdpbase.managers.plugin-manager.search-paths' ? [path.resolve(__dirname, '..')] : fallback) }
        : null)
    };
    const manager = new PluginManager(engine);
    await manager.initialize();
    expect(manager.getPluginNames()).toContain('DataPlugin');
    const html = await manager.execute('Data', 'P', { source: 'acct.dues' }, { userContext: VIEWER });
    expect(html).toContain('Not available');
  });

  describe('table', () => {
    test('shows the source\'s columns and rows, in the source\'s order', async () => {
      const h = harness();
      h.registry.register('acct', DUES);
      const html = await run(h, { source: 'acct.dues' });
      expect(headers(html)).toEqual(['Month', 'Amount', 'Status']);
      expect(rows(html)).toEqual([
        ['2026-02', '$1,250.50', 'paid'],
        ['2026-03', '$0.99', 'open'],
        ['2026-01', '$0.05', 'paid']
      ]);
    });

    test('the source gets the viewer and the other parameters the page author wrote', async () => {
      const h = harness();
      const read = vi.fn(async () => ({ columns: [{ key: 'a', label: 'A' }], rows: [{ a: 1 }] }));
      h.registry.register('acct', { name: 'dues', read });
      await run(h, { source: 'acct.dues', year: '2026', format: 'table', sort: 'a', max: 3, columns: 'a' });
      expect(read).toHaveBeenCalledTimes(1);
      const [viewer, params] = read.mock.calls[0] as unknown as [unknown, Record<string, unknown>];
      expect(viewer).toBe(VIEWER);
      expect(params).toEqual({ year: '2026' });
    });

    test('columns picks and orders the columns by key, with an optional header as key:Header', async () => {
      const h = harness();
      h.registry.register('acct', DUES);
      const html = await run(h, { source: 'acct.dues', columns: 'status:State, month' });
      expect(headers(html)).toEqual(['State', 'Month']);
      expect(rows(html)[0]).toEqual(['paid', '2026-02']);
    });

    test('a column the source does not offer is named in a message listing the ones it does', async () => {
      const h = harness();
      h.registry.register('acct', DUES);
      const html = await run(h, { source: 'acct.dues', columns: 'month,balance' });
      expect(html).toContain('balance');
      expect(html).toContain('month, amount, status');
      expect(html).not.toContain('<table');
    });

    test('sort orders by a column, and -desc reverses; numbers sort as numbers', async () => {
      const h = harness();
      h.registry.register('acct', DUES);
      expect(rows(await run(h, { source: 'acct.dues', sort: 'month' })).map((r) => r[0])).toEqual(['2026-01', '2026-02', '2026-03']);
      expect(rows(await run(h, { source: 'acct.dues', sort: 'month-desc' })).map((r) => r[0])).toEqual(['2026-03', '2026-02', '2026-01']);
      expect(rows(await run(h, { source: 'acct.dues', sort: 'amount' })).map((r) => r[0])).toEqual(['2026-01', '2026-03', '2026-02']);
    });

    test('max cuts the rows and says how many were left out', async () => {
      const h = harness();
      h.registry.register('acct', DUES);
      const html = await run(h, { source: 'acct.dues', sort: 'month', max: 2 });
      expect(rows(html).map((r) => r[0])).toEqual(['2026-01', '2026-02']);
      expect(html).toContain('Showing 2 of 3');
    });

    test('no rows is "Nothing to show.", or the author\'s own words', async () => {
      const h = harness();
      h.registry.register('acct', { name: 'none', read: async () => ({ columns: [{ key: 'a', label: 'A' }], rows: [] }) });
      expect(await run(h, { source: 'acct.none' })).toContain('Nothing to show.');
      expect(await run(h, { source: 'acct.none', empty: 'No dues <yet>' })).toContain('No dues &lt;yet&gt;');
    });

    test('a number column gets thousands separators; a date column is shown in the viewer\'s format', async () => {
      const h = harness();
      h.registry.register('acct', {
        name: 'misc',
        read: async () => ({
          columns: [{ key: 'n', label: 'N', type: 'number' }, { key: 'd', label: 'D', type: 'date' }],
          rows: [{ n: 1234567, d: '2026-03-01T10:00:00.000Z' }, { n: 'x', d: 'not a date' }]
        })
      });
      const [first, second] = rows(await run(h, { source: 'acct.misc' }));
      expect(first?.[0]).toBe('1,234,567');
      expect(first?.[1]).toContain('2026');
      expect(second).toEqual(['x', '']);
    });
  });

  describe('every value a source returns is escaped by core', () => {
    const hostile = '<script>alert(1)</script>';

    test('a script tag in a cell, a column label or a list item is shown as text', async () => {
      const h = harness();
      h.registry.register('acct', {
        name: 'evil',
        read: async () => ({
          columns: [{ key: 'a', label: hostile }, { key: 'b', label: 'B' }],
          rows: [{ a: hostile, b: '"><img src=x onerror=alert(1)>' }]
        })
      });
      for (const format of ['table', 'list']) {
        const html = await run(h, { source: 'acct.evil', format });
        expect(html).not.toContain('<script>');
        expect(html).not.toContain('<img');
        expect(html).toContain('&lt;script&gt;');
      }
    });

    test('a currency taken from a row cannot carry markup', async () => {
      const h = harness();
      h.registry.register('acct', {
        name: 'evil',
        read: async () => ({
          columns: [{ key: 'amount', label: 'A', type: 'money', currencyKey: 'cur' }],
          rows: [{ amount: 100, cur: '<script>' }]
        })
      });
      expect(await run(h, { source: 'acct.evil' })).not.toContain('<script>');
    });
  });

  describe('a source that fails is "Not available", never an error page', () => {
    test('a source that throws renders "Not available" and logs the source name and the cause', async () => {
      const h = harness();
      h.registry.register('acct', { name: 'dues', read: async () => { throw new Error('ledger is locked'); } });
      const html = await run(h, { source: 'acct.dues' });
      expect(html).toContain('Not available');
      expect(html).not.toContain('ledger is locked');
      expect(html).not.toContain('<table');
      expect(logger.error).toHaveBeenCalledTimes(1);
      const logged = (logger.error as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.map(String).join(' ');
      expect(logged).toContain('acct.dues');
      expect(logged).toContain('ledger is locked');
    });

    test('a source that throws before it returns a promise is handled the same way', async () => {
      const h = harness();
      h.registry.register('acct', { name: 'dues', read: () => { throw new Error('sync failure'); } });
      expect(await run(h, { source: 'acct.dues' })).toContain('Not available');
      expect(logger.error).toHaveBeenCalled();
    });

    test('a source that never answers renders "Not available" after the time limit, and logs it', async () => {
      vi.useFakeTimers();
      try {
        const h = harness();
        h.registry.register('acct', { name: 'dues', read: () => new Promise(() => { /* never settles */ }) });
        const pending = run(h, { source: 'acct.dues' });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await pending).toContain('Not available');
        const logged = (logger.error as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.map(String).join(' ');
        expect(logged).toContain('acct.dues');
      } finally {
        vi.useRealTimers();
      }
    });

    test('a source that returns something that is not columns and rows is "Not available"', async () => {
      const h = harness();
      h.registry.register('acct', { name: 'a', read: async () => ({ rows: 'many' }) as never });
      h.registry.register('acct', { name: 'b', read: async () => null as never });
      expect(await run(h, { source: 'acct.a' })).toContain('Not available');
      expect(await run(h, { source: 'acct.b' })).toContain('Not available');
      expect(logger.error).toHaveBeenCalledTimes(2);
    });

    test('an unknown source, or no add-on host at all, is "Not available" and reads nothing', async () => {
      expect(await run(harness(), { source: 'acct.missing' })).toContain('Not available');
      expect(await run(harness({ noAddonsManager: true }), { source: 'acct.dues' })).toContain('Not available');
    });

    test('with no viewer the source is not read', async () => {
      const h = harness({ userContext: undefined });
      const read = vi.fn(async () => ({ columns: [], rows: [] }));
      h.registry.register('acct', { name: 'dues', read });
      expect(await run(h, { source: 'acct.dues' })).toContain('Not available');
      expect(read).not.toHaveBeenCalled();
    });

    test('a page author who forgets source= gets a message saying so', async () => {
      const html = await run(harness(), {});
      expect(html).toContain('source=');
    });
  });

  describe('list', () => {
    test('maps each row to a label and a value: the first column is the label, the rest are the value', async () => {
      const h = harness();
      h.registry.register('acct', DUES);
      const html = await run(h, { source: 'acct.dues', format: 'list', columns: 'month,amount,status', sort: 'month' });
      expect(html).toContain('<ul');
      const items = html.split('<li').slice(1).map((li) => li.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[^ ]*? /, ''));
      expect(items).toHaveLength(3);
      expect(items[0]).toContain('2026-01');
      expect(items[0]).toContain('$0.05');
      expect(items[0]).toContain('paid');
      // not a list of page links: no anchors
      expect(html).not.toContain('<a ');
    });

    test('a single column is just the labels', async () => {
      const h = harness();
      h.registry.register('acct', DUES);
      const html = await run(h, { source: 'acct.dues', format: 'list', columns: 'month', sort: 'month' });
      expect(html.split('<li').length - 1).toBe(3);
      expect(html).not.toContain('$');
    });

    test('no rows is "Nothing to show."', async () => {
      const h = harness();
      h.registry.register('acct', { name: 'none', read: async () => ({ columns: [{ key: 'a', label: 'A' }], rows: [] }) });
      expect(await run(h, { source: 'acct.none', format: 'list' })).toContain('Nothing to show.');
    });
  });

  describe('count', () => {
    test('is the number of rows, with thousands separators, and ignores max', async () => {
      const h = harness();
      h.registry.register('acct', {
        name: 'many',
        read: async () => ({ columns: [{ key: 'a', label: 'A' }], rows: Array.from({ length: 1234 }, (_, i) => ({ a: i })) })
      });
      expect(await run(h, { source: 'acct.many', format: 'count', max: 5 })).toContain('1,234');
    });
  });

  test('count of no rows is 0, not "Nothing to show."', async () => {
    const h = harness();
    h.registry.register('acct', { name: 'none', read: async () => ({ columns: [], rows: [] }) });
    expect(await run(h, { source: 'acct.none', format: 'count' })).toBe('0');
  });

  test('a max that is not a positive whole number is a message, and the source is not read', async () => {
    const h = harness();
    const read = vi.fn(async () => ({ columns: [], rows: [] }));
    h.registry.register('acct', { name: 'dues', read });
    expect(await run(h, { source: 'acct.dues', max: 'lots' })).toContain('"max"');
    expect(read).not.toHaveBeenCalled();
  });

  test('an unknown format is a message naming the formats there are', async () => {
    const h = harness();
    h.registry.register('acct', DUES);
    const html = await run(h, { source: 'acct.dues', format: 'pie' });
    expect(html).toContain('table, list, count');
  });

  describe('money columns are minor units in a currency the data names', () => {
    const money = (column: Record<string, unknown>, row: Record<string, unknown>) => {
      const h = harness();
      h.registry.register('acct', { name: 'm', read: async () => ({ columns: [{ key: 'amount', label: 'A', type: 'money', ...column }], rows: [row] }) });
      return run(h, { source: 'acct.m' }).then((html) => rows(html)[0]?.[0]);
    };

    test('a fixed currency on the column', async () => {
      expect(await money({ currency: 'EUR' }, { amount: 125050 })).toContain('1,250.50');
    });

    test('a currency per row, from the field the column names in currencyKey; its own decimals apply', async () => {
      expect(await money({ currencyKey: 'cur' }, { amount: 1250, cur: 'JPY' })).toContain('1,250');
      expect(await money({ currencyKey: 'cur' }, { amount: 1250, cur: 'JPY' })).not.toContain('.');
      expect(await money({ currencyKey: 'cur' }, { amount: 1250, cur: 'USD' })).toContain('12.50');
    });

    test('a row\'s own currency wins over the column\'s', async () => {
      expect(await money({ currency: 'USD', currencyKey: 'cur' }, { amount: 100, cur: 'JPY' })).toContain('100');
      expect(await money({ currency: 'USD', currencyKey: 'cur' }, { amount: 100, cur: 'JPY' })).not.toContain('1.00');
    });

    test('no usable currency, or an amount that is not whole minor units, shows no number rather than a wrong one', async () => {
      expect(await money({}, { amount: 100 })).toBe('');
      expect(await money({ currencyKey: 'cur' }, { amount: 100, cur: 'dollars' })).toBe('');
      expect(await money({ currency: 'USD' }, { amount: 10.5 })).toBe('');
      expect(await money({ currency: 'USD' }, { amount: '100' })).toBe('');
      expect(await money({ currency: 'USD' }, { amount: null })).toBe('');
    });
  });

  describe('caching', () => {
    test('a source that names the topics it reads depends on each of them, before it reads', async () => {
      const h = harness();
      const order: string[] = [];
      h.dependsOn.mockImplementation((topic: string) => order.push(`dep:${topic}`));
      h.registry.register('acct', {
        name: 'dues',
        dependsOn: ['DuesManager', 'LedgerManager'],
        read: async () => { order.push('read'); return { columns: [], rows: [] }; }
      });
      await run(h, { source: 'acct.dues' });
      expect(order).toEqual(['dep:DuesManager', 'dep:LedgerManager', 'read']);
      expect(h.markVolatile).not.toHaveBeenCalled();
    });

    test('a source that names none keeps the page out of the cache', async () => {
      const h = harness();
      h.registry.register('acct', { name: 'dues', read: async () => ({ columns: [], rows: [] }) });
      await run(h, { source: 'acct.dues' });
      expect(h.markVolatile).toHaveBeenCalled();
      expect(h.dependsOn).not.toHaveBeenCalled();
    });

    test('a failing source is not cached either', async () => {
      const h = harness();
      h.registry.register('acct', { name: 'dues', dependsOn: ['DuesManager'], read: async () => { throw new Error('x'); } });
      await run(h, { source: 'acct.dues' });
      expect(h.markVolatile).toHaveBeenCalled();
    });

    test('an unknown source is not cached, so the page shows it once the add-on is loaded', async () => {
      const h = harness();
      await run(h, { source: 'acct.later' });
      expect(h.markVolatile).toHaveBeenCalled();
    });
  });
});
