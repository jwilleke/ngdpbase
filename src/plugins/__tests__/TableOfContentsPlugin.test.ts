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
  let readPage: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    page = PAGE;
    readPage = vi.fn(async () => ({ ok: true, value: { content: page, rawContent: page } }));
    const pageManager = { readPage };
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

  test('reduces link, code and image markup in a heading to its text', async () => {
    page = '## See [Foo](http://x) now\n\n## Use `a_b` here\n';
    const html = await pm.execute('TableOfContents', 'TestPage', {}, {});
    expect(html).toContain('<a href="#see-foo-now">See Foo now</a>');
    expect(html).toContain('<a href="#use-a_b-here">Use a_b here</a>');
  });

  test('escapes heading text', async () => {
    page = '## 1 < 2 <script>alert(1)</script> & "chips"\n';
    const html = await pm.execute('TableOfContents', 'TestPage', {}, {});
    expect(html).not.toContain('<script>');
    expect(html).toContain('1 &lt; 2');
    expect(html).toContain('&amp;');
    expect(html).toContain('&quot;chips&quot;');
  });

  test('lists setext headings', async () => {
    page = 'Setext\n======\n\ntext\n\nSub\n---\n';
    const html = await pm.execute('TableOfContents', 'TestPage', {}, {});
    expect(html).toContain('<a href="#setext">Setext</a>');
    expect(html).toContain('<a href="#sub">Sub</a>');
  });

  test('a heading line of trailing spaces renders in bounded time', async () => {
    page = '# a' + ' '.repeat(2500) + 'x\n';
    const start = Date.now();
    const html = await pm.execute('TableOfContents', 'TestPage', {}, {});
    expect(Date.now() - start).toBeLessThan(1000);
    expect(html).toContain('href="#a');
  });


  test('a long run of closing hashes renders in bounded time', async () => {
    page = '# a ' + '#'.repeat(20000) + 'x\n';
    const start = Date.now();
    await pm.execute('TableOfContents', 'TestPage', {}, {});
    expect(Date.now() - start).toBeLessThan(1000);
  });


  test('strips closing hashes from a heading', async () => {
    page = '## Title ##\n\n# Other #  \n';
    const html = await pm.execute('TableOfContents', 'TestPage', {}, {});
    expect(html).toContain('<a href="#title">Title</a>');
    expect(html).toContain('<a href="#other">Other</a>');
  });


  test('strips closing hashes from a heading', async () => {
    page = '## Title ##\n\n# Other #  \n';
    const html = await pm.execute('TableOfContents', 'TestPage', {}, {});
    expect(html).toContain('<a href="#title">Title</a>');
    expect(html).toContain('<a href="#other">Other</a>');
  });

  test('a long heading line holding U+2028 renders in bounded time', async () => {
    page = '# ' + ' '.repeat(40000) + 'x'.repeat(40000) + '\u2028y\n';
    const start = Date.now();
    await pm.execute('TableOfContents', 'TestPage', {}, {});
    expect(Date.now() - start).toBeLessThan(1000);
  });

  test('a level jump keeps list markup balanced', async () => {
    for (const src of ['# a\n### c\n## b', '## b\n# a']) {
      page = src;
      const html = await pm.execute('TableOfContents', 'TestPage', {}, {});
      expect(html).not.toContain('<ul><ul>');
      expect(html.match(/<li>/g)).toHaveLength(html.match(/<\/li>/g)?.length ?? 0);
      expect(html.match(/<ul>/g)).toHaveLength(html.match(/<\/ul>/g)?.length ?? 0);
      expect(html).not.toMatch(/<ul><\/li>|<\/ul><\/li><\/ul><\/li>$/);
    }
  });

  test('lists at most 1000 headings, in bounded time', async () => {
    page = Array.from({ length: 20000 }, (_, i) => `# h${i}`).join('\n');
    const start = Date.now();
    const html = await pm.execute('TableOfContents', 'TestPage', {}, {});
    expect(Date.now() - start).toBeLessThan(5000);
    expect(html.match(/<a /g)).toHaveLength(1000);
    expect(html).toContain('href="#h999"');
    expect(html).not.toContain('href="#h1000"');
  });

  test('a page of 200000 headings does not error', async () => {
    page = '# a\n'.repeat(200000);
    const html = await pm.execute('TableOfContents', 'TestPage', {}, {});
    expect(html).not.toContain('error');
    expect(html.match(/<a /g)).toHaveLength(1000);
  });

  test('a failed page read shows nothing', async () => {
    readPage.mockRejectedValueOnce(new Error('provider internals'));
    const html = await pm.execute('TableOfContents', 'TestPage', {}, {});
    expect(html).toBe('');
    expect(html).not.toContain('provider internals');
  });
});
