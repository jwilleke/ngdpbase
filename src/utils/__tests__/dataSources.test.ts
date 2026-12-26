/**
 * DataSourceRegistry (#2074): the table of named data sources an add-on
 * registers through `host.registerDataSource`, read by the core `[{Data}]`
 * plugin. Built like the import engine's export-source registry: the id is
 * `<owner>.<name>`, a malformed or taken name is refused, and everything one
 * owner registered can be dropped when that add-on stops.
 */
import { DataSourceRegistry } from '../dataSources';

const source = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  read: async () => ({ columns: [{ key: 'a', label: 'A' }], rows: [] }),
  ...extra
});

describe('DataSourceRegistry', () => {
  test('registers a source under <owner>.<name> and finds it by that id', () => {
    const registry = new DataSourceRegistry();
    expect(registry.register('accounting-dues', source('my-dues'))).toBe('accounting-dues.my-dues');
    expect(registry.get('accounting-dues.my-dues')).toMatchObject({ id: 'accounting-dues.my-dues', owner: 'accounting-dues', name: 'my-dues' });
    expect(registry.get('accounting-dues.other')).toBeUndefined();
  });

  test('refuses a name with a dot, a capital or a space, so no add-on can write into another add-on\'s prefix', () => {
    const registry = new DataSourceRegistry();
    for (const bad of ['other.rows', 'Rows', 'my rows', '', '-rows']) {
      expect(() => registry.register('mine', source(bad))).toThrow(/data source/i);
    }
    expect(registry.ids()).toEqual([]);
  });

  test('refuses a source with no read function', () => {
    const registry = new DataSourceRegistry();
    expect(() => registry.register('mine', { name: 'rows' } as never)).toThrow(/read\(\)/);
  });

  test('refuses a second source with the same id', () => {
    const registry = new DataSourceRegistry();
    registry.register('mine', source('rows'));
    expect(() => registry.register('mine', source('rows'))).toThrow(/already registered/);
  });

  test('forgetOwner drops what that owner registered and nothing else', () => {
    const registry = new DataSourceRegistry();
    registry.register('one', source('a'));
    registry.register('one', source('b'));
    registry.register('two', source('a'));
    expect(registry.forgetOwner('one')).toBe(2);
    expect(registry.ids()).toEqual(['two.a']);
    expect(registry.get('one.a')).toBeUndefined();
  });
});
