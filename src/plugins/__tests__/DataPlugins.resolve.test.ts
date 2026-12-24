/**
 * [{Stat}], [{List}] and [{DataTable}] resolve through PluginManager to the new
 * plugins, and [{Table}] still resolves to the JSPWiki marker (#3001).
 */
import path from 'path';
import PluginManager from '../../managers/PluginManager';

describe('Stat, List, DataTable and Table through PluginManager', () => {
  let pluginManager: PluginManager;
  const engine = {
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    getManager: (name: string) => (name === 'ConfigurationManager'
      ? { getProperty: (key: string, fallback: unknown) => (key === 'ngdpbase.managers.plugin-manager.search-paths' ? [path.resolve(__dirname, '..')] : fallback) }
      : null)
  };

  beforeAll(async () => {
    pluginManager = new PluginManager(engine as never);
    await pluginManager.initialize();
  });

  test('all three are loaded under their own names', () => {
    const names = pluginManager.getPluginNames();
    expect(names).toEqual(expect.arrayContaining(['StatPlugin', 'ListPlugin', 'DataTablePlugin', 'TablePlugin']));
  });

  test('[{Stat value="7" label="Seven"}] renders the number', async () => {
    const html = await pluginManager.execute('Stat', { value: '7', label: 'Seven' }, { pageName: 'P', linkGraph: {} });
    expect(html).toContain('>7<');
    expect(html).toContain('Seven');
  });

  test('[{Table}] still renders nothing', async () => {
    expect(await pluginManager.execute('Table', {}, { pageName: 'P', linkGraph: {} })).toBe('');
  });

  test('[{DataTable}] is not [{Table}]', async () => {
    const html = await pluginManager.execute('DataTable', {}, { pageName: 'P', linkGraph: {} });
    expect(html).toContain('DataTable needs');
  });
});
