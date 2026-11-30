/**
 * ReferringPagesPlugin tests
 *
 * @jest-environment node
 */

import ReferringPagesPluginModule from '../referringPagesPlugin';
import { asExecuted } from '../../test-support/plugins';

const ReferringPagesPlugin = asExecuted(ReferringPagesPluginModule);

const ctx = (pageName: string, linkGraph: Record<string, string[]> = {}) => ({
  pageName,
  linkGraph,
  engine: null
});

describe('ReferringPagesPlugin', () => {
  test('has correct name', () => {
    expect(ReferringPagesPlugin.name).toBe('ReferringPagesPlugin');
  });

  test('returns empty message when no referring pages', async () => {
    const result = await ReferringPagesPlugin.execute(ctx('TestPage'), {});
    expect(result).toContain('No pages currently refer');
  });

  test('returns list of referring pages', async () => {
    const linkGraph = { TestPage: ['PageA', 'PageB'] };
    const result = await ReferringPagesPlugin.execute(ctx('TestPage', linkGraph), {});
    expect(result).toContain('PageA');
    expect(result).toContain('PageB');
  });

  test('format=count returns count string', async () => {
    const linkGraph = { TestPage: ['PageA', 'PageB', 'PageC'] };
    const result = await ReferringPagesPlugin.execute(ctx('TestPage', linkGraph), { format: 'count' });
    expect(result).toContain('3');
  });

  test('show=count (legacy) returns count string', async () => {
    const linkGraph = { TestPage: ['PageA'] };
    const result = await ReferringPagesPlugin.execute(ctx('TestPage', linkGraph), { show: 'count' });
    expect(result).toContain('1');
  });

  test('max param limits results', async () => {
    const linkGraph = { TestPage: ['A', 'B', 'C', 'D', 'E'] };
    const result = await ReferringPagesPlugin.execute(ctx('TestPage', linkGraph), { max: '2' });
    // Should only show 2 links
    const linkCount = (result.match(/\/view\//g) ?? []).length;
    expect(linkCount).toBeLessThanOrEqual(2);
  });

  test('page param targets different page', async () => {
    const linkGraph = { OtherPage: ['RefA', 'RefB'] };
    const result = await ReferringPagesPlugin.execute(ctx('CurrentPage', linkGraph), { page: 'OtherPage' });
    expect(result).toContain('RefA');
    expect(result).toContain('RefB');
  });

  test('format=count returns "0" for empty linkGraph', async () => {
    const result = await ReferringPagesPlugin.execute(ctx('TestPage'), { format: 'count' });
    expect(result).toContain('0');
  });

  describe('the volatile mark (#1423)', () => {
    const withReferrers = (referring: string[]) => {
      const markVolatile = vi.fn();
      const context = {
        pageName: 'ModuBOX',
        linkGraph: {},
        userContext: { username: 'jim', roles: ['reader'] },
        engine: { getManager: () => ({ getReferringPagesFor: async () => referring }) },
        markVolatile
      };
      return { context, markVolatile };
    };

    test('marks the render volatile when the list names a private page', async () => {
      const { context, markVolatile } = withReferrers(['ModuBOX Notes', 'vaults/jim/journal/2026-11-18-1-journal-jim']);
      expect(await ReferringPagesPlugin.execute(context, {})).toContain('2026-11-18-1-journal-jim');
      expect(markVolatile).toHaveBeenCalled();
    });

    test('leaves the render cacheable when every page listed is shared', async () => {
      const { context, markVolatile } = withReferrers(['ModuBOX Notes']);
      expect(await ReferringPagesPlugin.execute(context, {})).toContain('ModuBOX Notes');
      expect(markVolatile).not.toHaveBeenCalled();
    });
  });

  test('initialize() does not throw', () => {
    expect(() => ReferringPagesPlugin.initialize?.({})).not.toThrow();
  });
});
