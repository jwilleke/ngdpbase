import * as fs from 'fs';
import * as path from 'path';
import matter from 'gray-matter';

/**
 * Old notice boxes (#2817): the pages ngdpbase ships (`required-pages/` and each
 * add-on's `pages/`) use GitHub alerts (`> [!NOTE]`), not the older
 * `%%information`, `%%warning` and `%%error` boxes. The old boxes still render on
 * user pages until the operator removes them; this test only keeps our own pages
 * from using them.
 *
 * A test page (system keyword `test-page`) is exempt: it exists to exercise the
 * old boxes' rendering, and `TestPages.test.ts` checks that.
 */
const root = path.resolve(__dirname, '../..');
const OLD_BOX_EVERY = /%%(information|warning|error)\b/g;

function shippedPageFiles(): string[] {
  const dirs = [path.join(root, 'required-pages')];
  const addons = path.join(root, 'addons');
  for (const addon of fs.readdirSync(addons)) {
    const pages = path.join(addons, addon, 'pages');
    if (fs.existsSync(pages)) dirs.push(pages);
  }
  return dirs.flatMap((dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => path.join(dir, f)));
}

/** The page text with fenced code blocks and inline code removed, where a page may name an old box without using it. */
function withoutCode(body: string): string {
  return body.replace(/^(```|~~~)[\s\S]*?^\1/gm, '').replace(/`[^`\n]*`/g, '');
}

describe('shipped pages use alerts, not the old boxes (#2817)', () => {
  const files = shippedPageFiles();

  test('there are shipped pages to check', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  test.each(files.map((f) => ({ name: path.relative(root, f), file: f })))('$name uses no old notice box', ({ file }) => {
    const parsed = matter(fs.readFileSync(file, 'utf8'));
    const keywords: unknown = parsed.data['system-keywords'];
    if (Array.isArray(keywords) && keywords.includes('test-page')) return;
    expect(withoutCode(parsed.content).match(OLD_BOX_EVERY) ?? []).toEqual([]);
  });
});
