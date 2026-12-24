/**
 * StatPlugin tests (#3001): `[{Stat label='Open' where='status=open'}]` shows
 * one number with a label. The number is a literal `value`, or the count of
 * the pages a tag, category or where query finds among those the viewer may open.
 */
import StatPluginModule from '../StatPlugin';
import { asExecuted } from '../../test-support/plugins';
import { build } from '../../test-support/pageDataContext';
import type { PluginContext, PluginParams, SimplePlugin } from '../types';

const StatPlugin = asExecuted(StatPluginModule) as unknown as SimplePlugin;
const run = async (context: PluginContext, params: PluginParams): Promise<string> =>
  (StatPlugin.execute as (c: PluginContext, p: PluginParams) => Promise<string>)(context, params);

describe('StatPlugin', () => {
  test('is named StatPlugin so [{Stat}] finds it', () => {
    expect(StatPlugin.name).toBe('StatPlugin');
  });

  describe('a literal value', () => {
    test('shows the value and the label', async () => {
      const html = await run(build().context, { value: 'OK', label: 'Status' });
      expect(html).toContain('ngdp-stat');
      expect(html).toMatch(/<div class="fs-2 fw-bold[^"]*">OK<\/div>/);
      expect(html).toMatch(/<div class="text-muted small[^"]*">Status<\/div>/);
    });

    test('a number gets thousands separators', async () => {
      const html = await run(build().context, { value: '12345', label: 'Users' });
      expect(html).toContain('>12,345<');
    });

    test('a value that is not a plain number is shown as written', async () => {
      const html = await run(build().context, { value: '3 of 40', label: 'Tests' });
      expect(html).toContain('>3 of 40<');
    });

    test('value and label are escaped', async () => {
      const html = await run(build().context, { value: '<img src=x onerror=alert(1)>', label: '<b>L</b>' });
      expect(html).not.toContain('<img');
      expect(html).not.toContain('<b>L</b>');
      expect(html).toContain('&lt;img');
    });

    test('a literal value reads no pages', async () => {
      const { context, calls } = build();
      await run(context, { value: '5', label: 'x' });
      expect(calls.listed).toEqual([]);
    });
  });

  describe('a page query', () => {
    test('counts the pages the query finds', async () => {
      const html = await run(build().context, { tag: 'ops', label: 'Ops pages' });
      expect(html).toContain('>2<');
      expect(html).toContain('Ops pages');
    });

    test('never counts a page the viewer may not open', async () => {
      // Alpha, Gamma and Secret are all tagged ops; Secret is hidden from the viewer.
      const html = await run(build().context, { tag: 'ops', label: 'x' });
      expect(html).not.toContain('>3<');
    });

    test('where and category work too', async () => {
      expect(await run(build().context, { where: 'status=open', label: 'Open' })).toContain('>2<');
      expect(await run(build().context, { category: 'Notes', label: 'Notes' })).toContain('>2<');
    });

    test('a query that finds nothing shows 0', async () => {
      expect(await run(build().context, { tag: 'nothing-has-this', label: 'None' })).toContain('>0<');
    });

    test('where on a withheld field is an error and shows no number', async () => {
      const html = await run(build().context, { where: 'acl=secret-acl-text', label: 'x' });
      expect(html).toContain('cannot be used');
      expect(html).not.toMatch(/>\d+</);
    });

    test('a bad where is an error that says how to write it, and shows no number', async () => {
      const html = await run(build().context, { where: 'status', label: 'x' });
      expect(html).toContain('key=value');
      expect(html).not.toContain('fs-2');
    });

    test('a failing PageManager is an error line, not a thrown error', async () => {
      const html = await run(build({ noPageManager: true }).context, { tag: 'ops', label: 'x' });
      expect(html).toContain('PageManager');
      expect(html).not.toContain('fs-2');
    });
  });

  describe('what the author wrote', () => {
    test('neither a value nor a query says what to add', async () => {
      const html = await run(build().context, { label: 'x' });
      expect(html).toContain('Stat needs');
      expect(html).toContain('value');
      expect(html).toContain('tag');
    });

    test('both a value and a query says to pick one', async () => {
      const html = await run(build().context, { value: '5', tag: 'ops', label: 'x' });
      expect(html).toContain('either');
      expect(html).not.toContain('fs-2');
    });

    test('a stat with no label still shows its number', async () => {
      const html = await run(build().context, { value: '9' });
      expect(html).toContain('>9<');
    });
  });
});
