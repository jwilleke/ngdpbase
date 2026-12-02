/**
 * TableOfContentsPlugin tests (#2627)
 *
 * Renders [{TableOfContents}] through PluginManager, as a page does, so a
 * missing plugin shows up as the "not found" text.
 *
 * @jest-environment node
 */
import path from 'path';
import fs from 'fs-extra';
import PluginManager from '../../managers/PluginManager';

const pluginsDir = path.resolve(__dirname, '..');

const PAGE = [
  '# Alpha',
  'text',
  '## Beta',
  'text',
  '```',
  '# not a heading',
  '```',
  '# Gamma',
  ''
].join('\n');

describe('TableOfContentsPlugin', () => {
  let pm: PluginManager;
  let page = PAGE;

  beforeEach(async () => {
    page = PAGE;
    const pageManager = {
      readPage: vi.fn(async () => ({ ok: true, value: { content: page, rawContent: page } }))
    };
    const engine = {
      getManager: (name: string) => (name === 'PageManager' ? pageManager : null),
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }
    };
    pm = new PluginManager(engine);
    pm.allowedRoots = [await fs.realpath(pluginsDir)];
    await pm.loadPlugin(path.join(pluginsDir, 'TableOfContentsPlugin.ts'));
  });

  test('renders one entry per heading and no not-found text', async () => {
    const html = await pm.execute('TableOfContents', 'TestPage', {}, {});
    expect(html).not.toContain('not found');
    expect(html).toContain('href="#alpha"');
    expect(html).toContain('href="#beta"');
    expect(html).toContain('href="#gamma"');
    expect(html.match(/<a /g)).toHaveLength(3);
    expect(html).not.toContain('not a heading');
  });

  test('max limits the heading depth', async () => {
    const html = await pm.execute('TableOfContents', 'TestPage', { max: 1 }, {});
    expect(html).toContain('href="#alpha"');
    expect(html).toContain('href="#gamma"');
    expect(html).not.toContain('href="#beta"');
  });

  test('title is shown and escaped', async () => {
    const html = await pm.execute('TableOfContents', 'TestPage', { title: 'Contents <b>' }, {});
    expect(html).toContain('Contents &lt;b&gt;');
    expect(html).not.toContain('<b>');
  });

  test('keeps underscores in the id, as the renderer does', async () => {
    page = '## my_var name\n';
    const html = await pm.execute('TableOfContents', 'TestPage', {}, {});
    expect(html).toContain('href="#my_var-name"');
  });
});
